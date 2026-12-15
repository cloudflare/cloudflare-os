// The editor's commands, driven the way a person drives them. client.ts is a gadget entry whose
// state is the module's own, so it is booted once, through main(gadget, host), against a fake
// `gadget` stub and a host that records the focus it is told, and driven through the DOM.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GadgetFocus, GadgetHost } from "@gadgets/bundled-blueprints/libraries/ui/client";
import type { Deck, GadgetStub, Slide } from "../files/lib/protocol.ts";
import type slides from "../files/client.ts";

const IMAGE = `data:image/png;base64,${"A".repeat(4000)}`;
const deck: Deck = {
  rev: 1, logo: null,
  slides: [{
    id: "s1", background: { color: "#FFFFFF" },
    blocks: [
      { id: "t1", type: "text", x: 36, y: 204, w: 760, props: { text: "old" } },
      { id: "l1", type: "bulletList", x: 36, y: 300, w: 500, props: { text: "one\ntwo" } },
      { id: "i1", type: "image", x: 800, y: 100, w: 200, h: 100, props: { src: "asset:abc" } },
      { id: "h1", type: "title", x: 36, y: 500, w: 700, props: { text: "My title", highlight: "title" } },
    ],
  }, {
    id: "s2", background: { color: "#FFFFFF" },
    blocks: [
      { id: "h2", type: "title", x: 36, y: 80, w: 700, props: { text: "Results" } },
      { id: "c1", type: "card", x: 36, y: 200, w: 300, h: 200, props: { eyebrow: "Q3", title: "Revenue", body: "Up 12%" } },
      { id: "sh1", type: "shape", x: 400, y: 200, w: 100, h: 100, props: { kind: "ellipse" } },
      { id: "a1", type: "arrow", x: 0, y: 0, props: { x1: 100, y1: 600, x2: 500, y2: 600, label: "next" } },
    ],
  }],
};
// The subscriber the client hands the server, which the server calls with each broadcast.
let subscriber: { deckPatched: (patch: unknown, meta: unknown) => void };
const gadget = {
  subscribe: vi.fn(async (s: typeof subscriber) => { subscriber = s; }),
  getDeck: vi.fn(async () => structuredClone(deck)),
  getUndoState: vi.fn(async () => ({ canUndo: false, canRedo: false })),
  getBrandAssets: vi.fn(async () => ({ coverOrange: "" })),
  getAsset: vi.fn(async (ref: string) => (ref === "asset:abc" ? IMAGE : null)),
  missingSvgRasters: vi.fn(async () => []),
  updateBlock: vi.fn(async () => true),
  updateBlocks: vi.fn(async () => true),
  addBlock: vi.fn(async () => "n1"),
  reorderBlock: vi.fn(async () => true),
  removeBlock: vi.fn(async () => true),
  undo: vi.fn(async () => true),
};
// The host: the editor is opened at a link to a card on slide 2.
const reports: Array<GadgetFocus | null> = [];
let focused: GadgetFocus | null = null;
let navigate!: (anchor: string) => boolean | Promise<boolean>;
let coldLanded: boolean | undefined;
const host: GadgetHost = {
  reportFocus: (focus) => { reports.push(focus); focused = focus; },
  onNavigate: async (fn) => { navigate = fn; coldLanded = await fn("s2#c1"); },
};
// The blocks of each slide frame animated, in order: the first is the deck being revealed.
const revealed: string[][] = [];
let bootReports: Array<GadgetFocus | null> = [];
let bootDeckReads = 0;

beforeAll(async () => {
  Object.assign(globalThis, {
    matchMedia: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    CSS: { escape: (v: string) => v, supports: () => false },
  });
  Element.prototype.scrollIntoView = () => {};
  // jsdom lays nothing out: a range has no boxes (live edits mark changed words by them).
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Element.prototype.animate = function (this: Element) {
    if (this.matches(".slide-frame")) revealed.push([...this.querySelectorAll("[data-block-id]")].map((n) => n.getAttribute("data-block-id")!));
    return { finished: Promise.resolve(), cancel() {} } as unknown as Animation;
  };
  // jsdom has no editing (`contentEditable` is a plain property there) and no `innerText`.
  Object.defineProperties(HTMLElement.prototype, {
    isContentEditable: { get(this: HTMLElement) { return ["true", "plaintext-only"].includes(this.contentEditable); } },
    innerText: { get(this: HTMLElement) { return this.textContent; } },
  });
  // Imported only now: the module reads matchMedia as it loads, which jsdom lacks until stubbed above.
  const entry = "../files/client.ts";
  const { default: app } = (await import(/* @vite-ignore */ entry)) as { default: typeof slides };
  await app.main(gadget as unknown as GadgetStub, host);
  bootReports = [...reports];
  bootDeckReads = gadget.getDeck.mock.calls.length;
  await navigate("s1");
  button("Edit slides").click();
});

beforeEach(() => vi.clearAllMocks());

const settle = () => new Promise((r) => setTimeout(r, 20));
const button = (label: string) => {
  const found = [...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === label);
  if (!found) throw new Error(`No "${label}" button`);
  return found;
};
const onStage = (id: string) => document.querySelector<HTMLElement>(`.stage-wrap [data-block-id="${id}"]`)!;
// The stage's zoom, as its transform shows it: the slide's scale and its centre's offset.
function stageView() {
  const m = /calc\(-50% ([+-]) ([\d.]+)px\), calc\(-50% ([+-]) ([\d.]+)px\)\) scale\(([\d.]+)\)/.exec(document.getElementById("stage")!.style.transform)!;
  return { panX: Number(m[1] + m[2]), panY: Number(m[3] + m[4]), scale: Number(m[5]) };
}
async function select(id: string, keys: MouseEventInit = {}) {
  onStage(id).dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, ...keys }));
  window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
  await settle();
}
// Types into an in-place field, leaving it focused (as clicking a floating-bar button does).
function type(field: HTMLElement, text: string) {
  field.tabIndex = 0;
  field.focus();
  field.textContent = text;
}
const calls = (...mocks: Array<ReturnType<typeof vi.fn>>) =>
  mocks.flatMap((m) => m.mock.calls.map((args, i) => ({ order: m.mock.invocationCallOrder[i], args }))).toSorted((a, b) => a.order - b.order).map((c) => c.args);
// The slide with props of one block changed.
const withProps = (slide: Slide, id: string, props: Record<string, string | number | boolean>): Slide =>
  ({ ...slide, blocks: slide.blocks.map((b) => b.id === id ? { ...b, props: { ...b.props, ...props } } : b) });

describe("in-place edits are saved before a command acts on the block", () => {
  it("Duplicate copies the text being typed", async () => {
    await select("t1");
    type(onStage("t1").querySelector<HTMLElement>(".inline-edit")!, "new");
    button("Duplicate").click();
    await settle();
    expect(calls(gadget.updateBlock, gadget.addBlock)).toEqual([
      ["s1", "t1", { props: { text: "new" } }],
      ["s1", expect.objectContaining({ type: "text", props: expect.objectContaining({ text: "new" }) })],
    ]);
  });

  it("Duplicate copies the text being typed in Format", async () => {
    await select("t1");
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    const field = document.querySelector<HTMLTextAreaElement>(".insp-scroll textarea")!;
    field.focus();
    field.value = "from format";
    button("Duplicate").click();
    await settle();
    expect(calls(gadget.updateBlock, gadget.addBlock)).toEqual([
      ["s1", "t1", { props: { text: "from format" } }],
      ["s1", expect.objectContaining({ type: "text", props: expect.objectContaining({ text: "from format" }) })],
    ]);
  });

  it("Bring forward saves the text being typed", async () => {
    await select("t1");
    type(onStage("t1").querySelector<HTMLElement>(".inline-edit")!, "newer");
    button("Bring forward").click();
    await settle();
    expect(calls(gadget.updateBlock, gadget.reorderBlock)).toEqual([
      ["s1", "t1", { props: { text: "newer" } }],
      ["s1", "t1", expect.any(Number)],
    ]);
  });

  it("a quick action on a bullet list saves the list's text first, so undo takes the formatting off first", async () => {
    await select("l1");
    type(onStage("l1").querySelector<HTMLElement>(".inline-edit")!, "uno");
    const compact = [...document.querySelectorAll("button")].find((b) => /compact/i.test(b.getAttribute("aria-label") ?? ""))!;
    compact.click();
    await settle();
    expect(calls(gadget.updateBlock)).toEqual([
      ["s1", "l1", { props: { text: "uno\ntwo" } }],
      ["s1", "l1", { props: { treatment: "compact" } }],
    ]);
  });
});

it("copied media is pasted as its data, so it survives the source's asset being deleted", async () => {
  await select("i1");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "c", metaKey: true, ctrlKey: true, bubbles: true }));
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "v", metaKey: true, ctrlKey: true, bubbles: true }));
  await settle();
  expect(gadget.addBlock).toHaveBeenCalledWith("s1", expect.objectContaining({ type: "image", props: expect.objectContaining({ src: IMAGE }) }));
});

it("a slow bullet-list save doesn't redraw over text being typed in another block", async () => {
  let reply!: (ok: boolean) => void;
  gadget.updateBlock.mockImplementationOnce(() => new Promise((resolve) => { reply = resolve; }));
  await select("l1");
  const row = onStage("l1").querySelector<HTMLElement>(".inline-edit")!;
  type(row, "late");
  row.blur();
  await settle();
  expect(gadget.updateBlock).toHaveBeenCalledWith("s1", "l1", { props: { text: "late\ntwo" } });
  await select("t1");
  const field = onStage("t1").querySelector<HTMLElement>(".inline-edit")!;
  type(field, "typing");
  reply(true);
  await settle();
  expect(field.isConnected).toBe(true);
  expect(field.textContent).toBe("typing");
  field.blur();
});

it("menu rows work from the keyboard, and their keys don't reach the slide", async () => {
  const more = button("More");
  more.click();
  const rows = [...document.querySelectorAll<HTMLElement>(".pop:not(.closing) .mi")];
  expect(rows.length).toBeGreaterThan(1);
  expect(document.activeElement).toBe(rows[0]);
  const key = (k: string) => {
    const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(e);
    return e;
  };
  expect(key("ArrowDown").defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(rows[1]);
  key("End");
  expect(document.activeElement).toBe(rows.at(-1));
  key("Escape");
  expect(document.querySelector(".pop:not(.closing)")).toBeNull();
  expect(document.activeElement).toBe(more);
});

// Enter on a selected block opens Format, but a focused toolbar button keeps its own Enter.
it("leaves Enter to a focused toolbar button while a block is selected", async () => {
  await select("t1");
  const more = button("More");
  more.focus();
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  more.dispatchEvent(enter);
  expect(enter.defaultPrevented).toBe(false);
  expect(document.activeElement).toBe(more);
});

describe("in-place text", () => {
  // Typing resumed in the original while Duplicate is waiting on the server is saved, not dropped.
  it("saves text typed while a duplicate is being made", async () => {
    await select("t1");
    let reply!: () => void;
    gadget.addBlock.mockImplementationOnce(() => new Promise((resolve) => { reply = () => resolve("n2"); }));
    button("Duplicate").click();
    await vi.waitFor(() => expect(reply).toBeDefined());
    const field = onStage("t1").querySelector<HTMLElement>(".inline-edit")!;
    type(field, "typed meanwhile");
    reply();
    await settle();
    expect(gadget.updateBlock).toHaveBeenCalledWith("s1", "t1", { props: { text: "typed meanwhile" } });
  });

  // A number set back to where it started is a change of its own.
  it("saves a Format number changed back to its first value", async () => {
    await select("t1");
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    document.querySelector<HTMLButtonElement>(".adv-toggle")!.click();
    const x = document.querySelector<HTMLInputElement>('input[data-key="pos-x"]')!;
    for (const v of ["37", "36"]) { x.value = v; x.dispatchEvent(new Event("change")); }
    expect(calls(gadget.updateBlock)).toEqual([["s1", "t1", { x: 37 }], ["s1", "t1", { x: 36 }]]);
    await settle();
    document.querySelector<HTMLButtonElement>(".adv-toggle")!.click();
  });

  it("saves the text being typed on Ctrl+S", async () => {
    await select("t1");
    const field = onStage("t1").querySelector<HTMLElement>(".inline-edit")!;
    type(field, "saved now");
    const key = new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true });
    field.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(true);
    await settle();
    expect(gadget.updateBlock).toHaveBeenCalledWith("s1", "t1", { props: { text: "saved now" } });
  });

  // A second drop while the first reconnect is still loading: live updates must resume.
  it("subscribes again when dropped during a reconnect", async () => {
    let deliver!: () => void;
    gadget.getDeck.mockImplementationOnce(() => new Promise((resolve) => { deliver = () => resolve(structuredClone(deck)); }));
    (subscriber as unknown as Disposable)[Symbol.dispose]();
    await vi.waitFor(() => expect(deliver).toBeDefined());
    expect(gadget.subscribe).toHaveBeenCalledTimes(1);
    (subscriber as unknown as Disposable)[Symbol.dispose]();
    deliver();
    await vi.waitFor(() => expect(gadget.subscribe).toHaveBeenCalledTimes(2));
    await settle();
  });

  // A reconnect brings a fresh snapshot; the text being typed stays, and is saved on blur.
  it("keeps the text being typed through a reconnect", async () => {
    await select("t1");
    const field = onStage("t1").querySelector<HTMLElement>(".inline-edit")!;
    type(field, "draft");
    (subscriber as unknown as Disposable)[Symbol.dispose]();
    await vi.waitFor(() => expect(gadget.getDeck).toHaveBeenCalled());
    await settle();
    expect(field.isConnected).toBe(true);
    field.blur();
    await settle();
    expect(gadget.updateBlock).toHaveBeenCalledWith("s1", "t1", { props: { text: "draft" } });
  });

  // A Format field's save finishing while slide text is being typed redraws around the field.
  it("keeps a field being typed in when a Format save finishes", async () => {
    await select("t1");
    let reply!: () => void;
    gadget.updateBlock.mockImplementationOnce(() => new Promise((resolve) => { reply = () => resolve(true); }));
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    const advanced = () => document.querySelector<HTMLButtonElement>(".adv-toggle")!;
    advanced().click();
    const x = document.querySelector<HTMLInputElement>('input[data-key="pos-x"]')!;
    x.value = "50";
    x.dispatchEvent(new Event("change"));
    expect(gadget.updateBlock).toHaveBeenCalledWith("s1", "t1", { x: 50 });
    const field = onStage("t1").querySelector<HTMLElement>(".inline-edit")!;
    type(field, "typing");
    reply();
    await settle();
    expect(field.isConnected).toBe(true);
    expect(document.activeElement).toBe(field);
    field.blur();
    await settle();
    advanced().click();
  });

  // Pasted lines become list items, rather than one item with the lines run together.
  it("splits lines pasted into a bullet row into items", async () => {
    await select("l1");
    const row = onStage("l1").querySelectorAll<HTMLElement>(".inline-edit")[0]!;
    row.tabIndex = 0;
    row.focus();
    const range = document.createRange();
    range.setStart(row.firstChild!, 3);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    const paste = Object.assign(new Event("beforeinput", { bubbles: true, cancelable: true }), {
      inputType: "insertFromPaste", data: null, isComposing: false,
      dataTransfer: { getData: (type: string) => (type === "text/plain" ? " A\r\nB" : "") },
    });
    row.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);
    (document.activeElement as HTMLElement).blur();
    await settle();
    expect(gadget.updateBlock).toHaveBeenCalledWith("s1", "l1", { props: { text: "one A\nB\ntwo" } });
  });

  // Chromium inserts pasted lines as <div>s; a highlighted title must keep them as lines.
  it("keeps the lines of text pasted into a highlighted title", async () => {
    await select("h1");
    const field = onStage("h1").querySelector<HTMLElement>(".inline-edit")!;
    expect(field.querySelector("span")).not.toBeNull();
    field.tabIndex = 0;
    field.focus();
    const range = document.createRange();
    range.selectNodeContents(field);
    range.collapse(false);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    const paste = Object.assign(new Event("beforeinput", { bubbles: true, cancelable: true }), {
      inputType: "insertFromPaste", data: null, isComposing: false,
      dataTransfer: { getData: (type: string) => (type === "text/plain" ? "\r\nsecond line" : "") },
    });
    field.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);
    field.blur();
    await settle();
    expect(gadget.updateBlock).toHaveBeenCalledWith("s1", "h1", { props: { text: "My title\nsecond line" } });
  });

  // A field stays up through a save while another field is being edited; typing its text back
  // to what it was before that save is a change of its own.
  it("saves a field changed back after a save it outlived", async () => {
    await select("t1");
    const field = onStage("t1").querySelector<HTMLElement>(".inline-edit")!;
    const before = field.textContent!;
    const other = Object.assign(document.createElement("div"), { contentEditable: "true", tabIndex: 0 });
    onStage("t1").parentElement!.appendChild(other);
    type(field, "changed");
    other.focus();
    await settle();
    expect(onStage("t1").querySelector(".inline-edit")).toBe(field);
    type(field, before);
    other.focus();
    await settle();
    other.remove();
    expect(gadget.updateBlock.mock.calls).toEqual([
      ["s1", "t1", { props: { text: "changed" } }],
      ["s1", "t1", { props: { text: before } }],
    ]);
  });

  // Enter confirming an input method's candidate is the IME's, not a command to finish editing.
  it("leaves Enter to an input method that is composing", async () => {
    await select("t1");
    const field = onStage("t1").querySelector<HTMLElement>(".inline-edit")!;
    type(field, "日本");
    const enter = new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true });
    field.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(field);
    expect(gadget.updateBlock).not.toHaveBeenCalled();
  });

  it("Delete saves the text being typed first, so undo brings it back", async () => {
    await select("t1");
    type(onStage("t1").querySelector<HTMLElement>(".inline-edit")!, "typed");
    button("Delete").click();
    await settle();
    expect(calls(gadget.updateBlock, gadget.removeBlock)).toEqual([
      ["s1", "t1", { props: { text: "typed" } }],
      ["s1", "t1"],
    ]);
  });
});

describe("edits racing the server's broadcasts", () => {
  let rev = 1;
  // The server's broadcast of the slide as `blocks` (fresh objects, as a real patch brings).
  const broadcast = async (blocks: Deck["slides"][number]["blocks"]) => {
    subscriber.deckPatched({ rev: rev + 1, base: rev, slides: { s1: { ...structuredClone(deck.slides[0]!), blocks: structuredClone(blocks) } } }, { canUndo: true, canRedo: false });
    rev++;
    await settle();
  };
  const press = (key: string) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const nudgeSaved = () => new Promise((r) => setTimeout(r, 450));

  // A broadcast of an earlier nudge save, arriving after more presses, must not be where the next
  // press starts from.
  it("keeps nudges made while an earlier nudge's broadcast was on its way", async () => {
    await broadcast(deck.slides[0]!.blocks);
    await select("i1");
    press("ArrowRight");
    await nudgeSaved();
    expect(gadget.updateBlocks).toHaveBeenLastCalledWith("s1", [{ id: "i1", patch: { x: 801, y: 100 } }]);
    press("ArrowRight");
    await broadcast(deck.slides[0]!.blocks.map((b) => b.id === "i1" ? { ...b, x: 801 } : b));
    press("ArrowRight");
    await nudgeSaved();
    expect(gadget.updateBlocks).toHaveBeenLastCalledWith("s1", [{ id: "i1", patch: { x: 803, y: 100 } }]);
  });

  // Undo right after a nudge restores the block: its broadcast is the server's word, not the
  // position the nudge gave the block.
  it("lets an undo right after a nudge put the block back", async () => {
    await broadcast(deck.slides[0]!.blocks);
    await select("i1");
    // The server broadcasts each change before it replies.
    let replyToNudge!: () => void;
    gadget.updateBlocks.mockImplementationOnce(() => new Promise((resolve) => { replyToNudge = () => resolve(true); }));
    press("ArrowRight");
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(gadget.undo).toHaveBeenCalled();
    await broadcast(deck.slides[0]!.blocks.map((b) => b.id === "i1" ? { ...b, x: 801 } : b));
    await broadcast(deck.slides[0]!.blocks);
    replyToNudge();
    await settle();
    press("ArrowRight");
    await nudgeSaved();
    expect(gadget.updateBlocks).toHaveBeenLastCalledWith("s1", [{ id: "i1", patch: { x: 801, y: 100 } }]);
  });

  // The editor outlives a broadcast that replaces its block; Duplicate must copy what was typed.
  it("Duplicate copies text typed into an editor that outlived a broadcast", async () => {
    await broadcast(deck.slides[0]!.blocks);
    await select("t1");
    type(onStage("t1").querySelector<HTMLElement>(".inline-edit")!, "draft");
    await broadcast(deck.slides[0]!.blocks);
    button("Duplicate").click();
    await settle();
    expect(gadget.addBlock).toHaveBeenCalledWith("s1", expect.objectContaining({ props: expect.objectContaining({ text: "draft" }) }));
  });

  // A Format field that outlives a broadcast edits the deck's block, not the one it was drawn for.
  it("Duplicate copies a position typed into a Format field that outlived a broadcast", async () => {
    await broadcast(deck.slides[0]!.blocks);
    await select("t1");
    press("Enter");
    await settle();
    const advanced = () => document.querySelector<HTMLButtonElement>(".adv-toggle")!;
    advanced().click();
    const x = document.querySelector<HTMLInputElement>('input[data-key="pos-x"]')!;
    x.focus();
    x.value = "101";
    x.dispatchEvent(new Event("change", { bubbles: true }));
    await broadcast(deck.slides[0]!.blocks.map((b) => b.id === "t1" ? { ...b, x: 101 } : b));
    expect(document.activeElement).toBe(x);
    x.value = "102";
    x.dispatchEvent(new Event("change", { bubbles: true }));
    button("Duplicate").click();
    await settle();
    expect(gadget.addBlock).toHaveBeenCalledWith("s1", expect.objectContaining({ x: 126 }));
    advanced().click();
  });

  // Splitting a bullet row is undone by ⌘Z (the browser's undo can't follow it).
  it("undoes and redoes a bullet row split", async () => {
    await broadcast(deck.slides[0]!.blocks);
    await select("l1");
    const rows = () => [...onStage("l1").querySelectorAll<HTMLElement>(".inline-edit")];
    const first = rows()[0]!;
    first.tabIndex = 0;
    first.focus();
    const range = document.createRange();
    range.setStart(first.firstChild!, 1);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(rows().map((r) => r.textContent)).toEqual(["o", "ne", "two"]);
    const undo = (shiftKey = false) => (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, shiftKey, bubbles: true, cancelable: true }));
    undo();
    expect(rows().map((r) => r.textContent)).toEqual(["one", "two"]);
    undo(true);
    expect(rows().map((r) => r.textContent)).toEqual(["o", "ne", "two"]);
    (document.activeElement as HTMLElement).blur();
    await settle();
  });

  // The asset sweep may delete the raster of artwork gone from the deck and its history: when the
  // artwork comes back, the server is asked again whether it has one.
  it("asks about an SVG's raster again when the artwork returns", async () => {
    const svg = { id: "v1", type: "svg", x: 0, y: 0, w: 100, h: 100, props: { markup: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>' } };
    const rasterPass = () => new Promise((r) => setTimeout(r, 1700));
    await broadcast([...deck.slides[0]!.blocks, svg]);
    await vi.waitFor(() => expect(gadget.missingSvgRasters).toHaveBeenCalledTimes(1), { timeout: 3000 });
    await broadcast(deck.slides[0]!.blocks);
    await rasterPass();
    await broadcast([...deck.slides[0]!.blocks, svg]);
    await vi.waitFor(() => expect(gadget.missingSvgRasters).toHaveBeenCalledTimes(2), { timeout: 3000 });
    await broadcast(deck.slides[0]!.blocks);
  }, 10_000);
});

describe("focus", () => {
  let rev = 1;
  const s1 = deck.slides[0]!, s2 = deck.slides[1]!;
  // The server's broadcast of these slides (and slide order, when given).
  const broadcast = async (slides: Record<string, Slide>, order?: string[]) => {
    subscriber.deckPatched({ rev: rev + 1, base: rev, slides: structuredClone(slides), ...(order && { order }) }, { canUndo: true, canRedo: false });
    rev++;
    await settle();
  };
  const without = (slide: Slide, id: string): Slide => ({ ...slide, blocks: slide.blocks.filter((b) => b.id !== id) });
  // A broadcast after a missed one: the editor re-reads the deck, which the server now has as `slides`.
  const reread = async (slides: Slide[]) => {
    rev += 2;
    gadget.getDeck.mockResolvedValueOnce({ ...structuredClone(deck), rev, slides: structuredClone(slides) });
    subscriber.deckPatched({ rev, base: rev - 1, slides: {} }, { canUndo: true, canRedo: false });
    await settle();
  };
  const key = (k: string) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  const click = (node: Element) => node.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
  const frame = () => document.querySelector<HTMLElement>("#stage .slide-frame")!;
  const textIn = (root: Node) => document.createTreeWalker(root, NodeFilter.SHOW_TEXT).nextNode() as Text;
  const selectText = (node: Node, start: number, end: number) => {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  };
  const clearText = () => {
    getSelection()!.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
  };
  const s1Focus = { anchor: "s1", label: "Slide 1 › “My title”" };
  // Slide 2 with a block that has the same id (and look) as slide 1's `t1`, and a third slide.
  const s2Shared: Slide = { ...s2, blocks: [structuredClone(s1.blocks[0]!), ...s2.blocks] };
  const s3: Slide = { id: "s3", background: { color: "#FFFFFF" }, blocks: [] };
  const s2Alone = { anchor: "s2", label: "Slide 1 › “Results”" };

  // Start from the deck as the server has it: earlier tests typed into its blocks.
  beforeAll(async () => {
    (document.activeElement as HTMLElement | null)?.blur();
    (subscriber as unknown as Disposable)[Symbol.dispose]();
    await vi.waitFor(() => expect(gadget.getDeck).toHaveBeenCalled());
    await settle();
    expect(await navigate("s1")).toBe(true);
  });

  it("opens at the spot it was linked to before revealing the deck, reporting nothing before", () => {
    expect(coldLanded).toBe(true);
    expect(bootReports).toEqual([{ anchor: "s2#c1", label: "Slide 2 › “Q3 Revenue Up 12%”", context: "Q3\nRevenue\nUp 12%" }]);
    expect(revealed[0]).toContain("c1");
    expect(bootDeckReads).toBe(1);
  });

  describe("editing", () => {
    it("reports the selected block, and every block of a multi-selection", async () => {
      await select("h1");
      expect(focused).toEqual({ anchor: "s1#h1", label: "Slide 1 › “My title”", context: "My title" });
      await select("t1", { shiftKey: true });
      expect(focused).toEqual({ anchor: "s1#t1,h1", label: "Slide 1 › 2 blocks", context: "Text: old\nTitle: My title" });
    });

    it("describes an image by its size, never by its data", async () => {
      await select("i1");
      expect(focused).toEqual({ anchor: "s1#i1", label: "Slide 1 › Image", context: "Image (200×100)" });
      expect(JSON.stringify(reports)).not.toContain("base64");
    });

    it("gives text selected in a block as the context", async () => {
      await select("t1");
      selectText(textIn(onStage("t1").querySelector(".inline-edit")!), 0, 2);
      await vi.waitFor(() => expect(focused).toEqual({ anchor: "s1#t1", label: "Slide 1 › “old”", context: "ol" }));
      clearText();
      await vi.waitFor(() => expect(focused?.context).toBe("old"));
    });

    it("keeps the focus when the page loses focus, as when the user turns to the chat", async () => {
      await select("h1");
      vi.useFakeTimers();
      try {
        window.dispatchEvent(new FocusEvent("blur"));
        document.body.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
        vi.advanceTimersByTime(1000);
      } finally {
        vi.useRealTimers();
      }
      expect(focused?.anchor).toBe("s1#h1");
    });

    it("follows remote changes: new words, and a deleted block falls back to its slide", async () => {
      await select("h1");
      await broadcast({ s1: { ...s1, blocks: s1.blocks.map((b) => b.id === "h1" ? { ...b, props: { ...b.props, text: "Fresh title" } } : b) } });
      expect(focused).toEqual({ anchor: "s1#h1", label: "Slide 1 › “Fresh title”", context: "Fresh title" });
      await broadcast({ s1: without(s1, "h1") });
      expect(focused).toEqual({ anchor: "s1", label: "Slide 1" });
      await broadcast({ s1 });
    });

    it("reports a number as the stage shows it: a block's words, the slide's title", async () => {
      await broadcast({ s1: withProps(s1, "t1", { text: 42 }) });
      await select("t1");
      expect(onStage("t1").textContent).toBe("42");
      expect(focused).toEqual({ anchor: "s1#t1", label: "Slide 1 › “42”", context: "42" });
      await broadcast({ s1: withProps(s1, "h1", { text: 2026 }) });
      expect(await navigate("s1")).toBe(true);
      expect(focused).toEqual({ anchor: "s1", label: "Slide 1 › “2026”" });
      await broadcast({ s1 });
    });

    it("shows a number or flag in Format as the stage does, and saves nothing when tabbed through", async () => {
      await broadcast({ s2: withProps(s2, "c1", { eyebrow: true, body: 0 }) });
      expect(await navigate("s2#c1")).toBe(true);
      key("Enter");
      await settle();
      const rows = [...document.querySelectorAll(".insp-scroll .frow")];
      const eyebrow = rows.find((r) => r.querySelector("label")?.textContent === "Eyebrow")!.querySelector("input")!;
      const body = rows.find((r) => r.querySelector("label")?.textContent === "Body")!.querySelector("textarea")!;
      expect([eyebrow.value, body.value]).toEqual(["true", "0"]);
      for (const field of [eyebrow, body]) { field.focus(); field.blur(); }
      await settle();
      expect(gadget.updateBlock).not.toHaveBeenCalled();
      await broadcast({ s2 });
    });

    // The stage keeps what is being typed through a remote change: so does the report, until both catch up.
    it("holds the report while a remote change waits on text being typed, then catches up", async () => {
      await navigate("s1");
      await select("t1");
      const field = onStage("t1").querySelector<HTMLElement>(".inline-edit")!;
      type(field, "My draft");
      const before = reports.length;
      await broadcast({ s1: withProps(s1, "t1", { text: "Remote words" }) });
      expect(field.isConnected).toBe(true);
      expect(JSON.stringify(reports.slice(before))).not.toContain("Remote words");
      expect(focused).toEqual({ anchor: "s1#t1", label: "Slide 1 › “old”", context: "old" });
      // Typed back to what it was, so leaving it saves nothing and the stage redraws.
      field.textContent = "old";
      field.blur();
      await settle();
      expect(gadget.updateBlock).not.toHaveBeenCalled();
      expect(onStage("t1").textContent).toBe("Remote words");
      expect(focused).toEqual({ anchor: "s1#t1", label: "Slide 1 › “Remote words”", context: "Remote words" });
      await broadcast({ s1 });
    });

    it("reports the text typed once it is saved over a remote change that waited on it", async () => {
      await navigate("s1");
      await select("t1");
      const field = onStage("t1").querySelector<HTMLElement>(".inline-edit")!;
      type(field, "My draft");
      await broadcast({ s1: withProps(s1, "t1", { text: "Remote words" }) });
      expect(focused).toEqual({ anchor: "s1#t1", label: "Slide 1 › “old”", context: "old" });
      field.blur();
      await settle();
      expect(gadget.updateBlock).toHaveBeenCalledWith("s1", "t1", { props: { text: "My draft" } });
      expect(onStage("t1").textContent).toBe("My draft");
      expect(focused).toEqual({ anchor: "s1#t1", label: "Slide 1 › “My draft”", context: "My draft" });
      await broadcast({ s1 });
    });

    it("holds the report while a fresh snapshot waits on text being typed, then catches up", async () => {
      await navigate("s1");
      await select("t1");
      const field = onStage("t1").querySelector<HTMLElement>(".inline-edit")!;
      type(field, "My draft");
      const before = reports.length;
      await reread([withProps(s1, "t1", { text: "Remote words" }), s2]);
      expect(gadget.getDeck).toHaveBeenCalled();
      expect(field.isConnected).toBe(true);
      expect(JSON.stringify(reports.slice(before))).not.toContain("Remote words");
      field.textContent = "old";
      field.blur();
      await settle();
      expect(onStage("t1").textContent).toBe("Remote words");
      expect(focused).toEqual({ anchor: "s1#t1", label: "Slide 1 › “Remote words”", context: "Remote words" });
      await broadcast({ s1 });
    });

    it("holds the report while a remote change waits on a drag, then catches up", async () => {
      await navigate("s1");
      await select("i1");
      onStage("i1").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 0, clientY: 0 }));
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 40, clientY: 0 }));
      expect(document.getElementById("root")!.classList).toContain("dragging");
      const before = reports.length;
      await broadcast({ s1: withProps(s1, "i1", { alt: "Remote words" }) });
      expect(JSON.stringify(reports.slice(before))).not.toContain("Remote words");
      expect(focused?.label).toBe("Slide 1 › Image");
      window.dispatchEvent(new MouseEvent("pointerup", { clientX: 40, clientY: 0 }));
      await settle();
      expect(focused).toEqual({ anchor: "s1#i1", label: "Slide 1 › “Remote words”", context: "Remote words" });
      await broadcast({ s1 });
    });

    // A drag redraws the stage itself, catching it up: the report follows, off a block deleted meanwhile.
    it("catches the report up when a drag's own redraw shows a remote change", async () => {
      expect(await navigate("s2#a1")).toBe(true);
      onStage("a1").lastElementChild!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 0, clientY: 0 }));
      await broadcast({ s2: without(s2, "a1") });
      expect(focused?.anchor).toBe("s2#a1");
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 40, clientY: 0 }));
      await settle();
      expect(onStage("a1")).toBeNull();
      expect(focused).toEqual({ anchor: "s2", label: "Slide 2 › “Results”" });
      window.dispatchEvent(new MouseEvent("pointerup", { clientX: 40, clientY: 0 }));
      await settle();
      await broadcast({ s2 });
    });

    it("follows a link to a slide, a block, or several blocks, selecting them", async () => {
      expect(await navigate("s2#c1,sh1")).toBe(true);
      expect(focused).toEqual({ anchor: "s2#c1,sh1", label: "Slide 2 › 2 blocks", context: "Card: Q3 Revenue Up 12%\nShape (ellipse)" });
      expect(onStage("c1").style.outline).toContain("solid");
      expect(onStage("sh1").style.outline).toContain("solid");
      expect(await navigate("s2#sh1")).toBe(true);
      expect(focused).toEqual({ anchor: "s2#sh1", label: "Slide 2 › Shape", context: "Shape (ellipse)" });
      expect(await navigate("s2")).toBe(true);
      expect(focused).toEqual({ anchor: "s2", label: "Slide 2 › “Results”" });
      expect(onStage("c1").style.outline).not.toContain("solid");
    });

    it("gives the blocks a link selects a halo, with no viewing hover preview", async () => {
      expect(await navigate("s2#c1,sh1")).toBe(true);
      for (const id of ["c1", "sh1"]) expect(onStage(id).style.boxShadow).toBeTruthy();
      expect(frame().classList).not.toContain("view-pick");
      expect(await navigate("s2")).toBe(true);
      expect(onStage("c1").style.boxShadow).toBe("");
    });

    it("lands on the slide of a link whose blocks are gone", async () => {
      expect(await navigate("s1#gone,also-gone")).toBe(true);
      expect(focused).toEqual(s1Focus);
      expect(onStage("t1")).not.toBeNull();
      expect([...document.querySelectorAll<HTMLElement>("#stage [data-block-id]")].filter((n) => n.style.outline.includes("solid"))).toEqual([]);
    });

    it("refuses a link to a slide that is gone, or one it didn't write, and stays put", async () => {
      await navigate("s2#c1");
      const before = focused;
      for (const anchor of ["gone", "gone#c1", "", "#c1", "s2#", "s2##c1", "s2#c1#sh1", "s2#c1,", "s2 #c1", `s2#${"x".repeat(300)}`]) {
        expect(await navigate(anchor)).toBe(false);
      }
      expect(focused).toEqual(before);
      expect(onStage("c1").style.outline).toContain("solid");
      // Ids are matched against the slide's blocks, never used as written.
      expect(await navigate('s1#"],[data-block-id')).toBe(true);
      expect(focused).toEqual(s1Focus);
    });

    it("follows a percent-encoded link, and refuses a malformed one", async () => {
      expect(await navigate("s%32#c%31")).toBe(true);
      expect(focused?.anchor).toBe("s2#c1");
      expect(await navigate("s1#%ZZ")).toBe(false);
      expect(focused?.anchor).toBe("s2#c1");
    });

    it("leaves text being typed alone: a link neither saves it nor takes the stage", async () => {
      await navigate("s1");
      await select("t1");
      const field = onStage("t1").querySelector<HTMLElement>(".inline-edit")!;
      type(field, "half typed");
      expect(await navigate("s2#c1")).toBe(false);
      expect(gadget.updateBlock).not.toHaveBeenCalled();
      expect(field.isConnected).toBe(true);
      expect(document.activeElement).toBe(field);
      expect(focused?.anchor).toBe("s1#t1");
      // Typed back to what it was, so leaving it saves nothing.
      field.textContent = "old";
      field.blur();
      await settle();
      expect(gadget.updateBlock).not.toHaveBeenCalled();
    });

    it("leaves a Format field being typed in alone", async () => {
      await select("t1");
      key("Enter");
      await settle();
      const field = document.querySelector<HTMLTextAreaElement>(".insp-scroll textarea")!;
      field.focus();
      expect(await navigate("s2")).toBe(false);
      expect(document.activeElement).toBe(field);
      expect(onStage("t1")).not.toBeNull();
      field.blur();
      await settle();
      expect(gadget.updateBlock).not.toHaveBeenCalled();
    });

    it("leaves a drag alone", async () => {
      onStage("i1").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 0, clientY: 0 }));
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 40, clientY: 0 }));
      expect(document.getElementById("root")!.classList).toContain("dragging");
      expect(await navigate("s2")).toBe(false);
      expect(onStage("i1")).not.toBeNull();
      expect(document.getElementById("root")!.classList).toContain("dragging");
      expect(calls(gadget.updateBlock, gadget.updateBlocks)).toEqual([]);
      window.dispatchEvent(new MouseEvent("pointerup", { clientX: 0, clientY: 0 }));
      await settle();
    });

    it("leaves a press on a block alone until it is released", async () => {
      await navigate("s1");
      onStage("t1").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 0, clientY: 0 }));
      expect(await navigate("s2#c1")).toBe(false);
      expect(onStage("t1")).not.toBeNull();
      expect(focused?.anchor).toBe("s1");
      window.dispatchEvent(new MouseEvent("pointerup", { clientX: 0, clientY: 0 }));
      await settle();
      expect(await navigate("s2#c1")).toBe(true);
      expect(focused?.anchor).toBe("s2#c1");
      expect(onStage("c1").style.outline).toContain("solid");
    });

    // Let go of outside the frame (in the Workshop), a press sends no release: the frame's blur ends it.
    it("lets go of a press released outside the frame", async () => {
      await navigate("s1");
      onStage("t1").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 0, clientY: 0 }));
      expect(await navigate("s2#c1")).toBe(false);
      window.dispatchEvent(new Event("blur"));
      expect(await navigate("s2#c1")).toBe(true);
      expect(focused?.anchor).toBe("s2#c1");
    });

    // A drag holds the pointer on the stage: the frame's blur, or the stage losing the pointer, ends it.
    it.each([
      ["a block drag", "s1", () => onStage("i1")],
      ["a box selection", "s1", () => document.querySelector(".stage-wrap")!],
      ["a resize", "s1#i1", () => [...onStage("i1").children].find((n) => (n as HTMLElement).style.cursor === "nwse-resize")!],
      ["an arrow end's drag", "s2#a1", () => onStage("a1").lastElementChild!],
    ])("ends %s let go of outside the frame", async (_, at, target) => {
      const wrap = document.querySelector<HTMLElement>(".stage-wrap")!;
      const root = document.getElementById("root")!;
      // (jsdom has no pointer capture.)
      Object.assign(wrap, { setPointerCapture() {}, hasPointerCapture: () => true, releasePointerCapture() {} });
      try {
        for (const end of ["blur", "lostpointercapture"]) {
          expect(await navigate(at)).toBe(true);
          target().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 0, clientY: 0, pointerId: 1 }));
          window.dispatchEvent(new MouseEvent("pointermove", { clientX: 40, clientY: 40 }));
          expect(root.classList).toContain("dragging");
          expect(await navigate("s2#c1")).toBe(false);
          if (end === "blur") window.dispatchEvent(new Event("blur"));
          else {
            // The hold passing to the stage from what was pressed (as on touch), or another pointer's, is no loss.
            wrap.querySelector("[data-block-id]")!.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 1 }));
            wrap.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 2 }));
            expect(root.classList).toContain("dragging");
            expect(await navigate("s2#c1")).toBe(false);
            wrap.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 1 }));
          }
          expect(root.classList).not.toContain("dragging");
          expect(await navigate("s2#c1")).toBe(true);
        }
      } finally {
        for (const method of ["setPointerCapture", "hasPointerCapture", "releasePointerCapture"]) delete (wrap as unknown as Record<string, unknown>)[method];
        await broadcast({ s1, s2 });
      }
    });

    it("leaves a slide being dragged in the slide list alone", async () => {
      await navigate("s1#t1");
      const row = document.querySelector<HTMLElement>(".slide-list .srow")!;
      row.dispatchEvent(new Event("dragstart", { bubbles: true }));
      expect(await navigate("s2")).toBe(false);
      expect(focused?.anchor).toBe("s1#t1");
      expect(onStage("t1").style.outline).toContain("solid");
      row.dispatchEvent(new Event("dragend", { bubbles: true }));
      expect(await navigate("s2")).toBe(true);
    });

    it("leaves the floating bar's font size being typed in alone", async () => {
      await navigate("s1#t1");
      const size = document.querySelector<HTMLInputElement>(".blockbar .bb-size-input")!;
      size.focus();
      expect(await navigate("s2")).toBe(false);
      expect(document.activeElement).toBe(size);
      expect(focused?.anchor).toBe("s1#t1");
      size.blur();
      expect(gadget.updateBlock).not.toHaveBeenCalled();
    });

    it("reports a link's spot again even when it is the one last reported (the host has dropped it)", async () => {
      await navigate("s2#c1");
      const before = reports.length;
      expect(await navigate("s2#c1")).toBe(true);
      expect(reports.slice(before)).toEqual([focused]);
      expect(focused?.anchor).toBe("s2#c1");
    });

    it("leaves an open palette alone: what it picks applies to the selection", async () => {
      await navigate("s1#t1");
      document.querySelector<HTMLButtonElement>(".blockbar .bb-color")!.click();
      expect(document.querySelector(".pop:not(.closing)")).not.toBeNull();
      expect(await navigate("s2#c1")).toBe(false);
      expect(document.querySelector(".pop:not(.closing)")).not.toBeNull();
      expect(focused?.anchor).toBe("s1#t1");
      expect(onStage("t1").style.outline).toContain("solid");
      key("Escape");
      expect(await navigate("s2#c1")).toBe(true);
    });

    it("restores the on-screen focus report when a palette that blocked navigation is closed", async () => {
      await navigate("s1#t1");
      document.querySelector<HTMLButtonElement>(".blockbar .bb-color")!.click();
      const before = reports.length;
      expect(await navigate("s2#c1")).toBe(false);
      key("Escape");
      await vi.waitFor(() => expect(reports.slice(before).at(-1)).toEqual({ anchor: "s1#t1", label: "Slide 1 › “old”", context: "old" }));
    });

    it("rebuilds the floating bar for a block with the same id on another slide", async () => {
      await broadcast({ s2: s2Shared });
      await navigate("s1#t1");
      expect(await navigate("s2#t1")).toBe(true);
      document.querySelector<HTMLButtonElement>('.blockbar:not(.closing) [aria-label="Bring forward"]')!.click();
      await settle();
      expect(gadget.reorderBlock).toHaveBeenCalledWith("s2", "t1", expect.any(Number));
      expect(gadget.reorderBlock).not.toHaveBeenCalledWith("s1", expect.anything(), expect.anything());
      await broadcast({ s2 });
    });

    it("keeps apart floating bars for slide and block ids that only differ in where a # falls", async () => {
      const text = (id: string) => ({ ...structuredClone(s1.blocks[0]!), id });
      const slideAB: Slide = { ...s1, id: "a#b", blocks: [text("c"), text("x")] };
      const slideA: Slide = { ...s1, id: "a", blocks: [text("b#c"), text("x")] };
      await broadcast({ "a#b": slideAB, a: slideA }, ["s1", "s2", "a#b", "a"]);
      expect(await navigate("a%23b#c")).toBe(true);
      expect(await navigate("a#b%23c")).toBe(true);
      document.querySelector<HTMLButtonElement>('.blockbar:not(.closing) [aria-label="Bring forward"]')!.click();
      await settle();
      expect(gadget.reorderBlock.mock.calls).toEqual([["a", "b#c", 1]]);
      await broadcast({ s1, s2 }, ["s1", "s2"]);
    });

    it("drops a selection whose slide is deleted, though the next slide has a block of that id", async () => {
      await broadcast({ s2: s2Shared });
      await navigate("s1#t1");
      await broadcast({ s2: s2Shared, s3 }, ["s2", "s3"]);
      expect(focused).toEqual(s2Alone);
      expect([...document.querySelectorAll<HTMLElement>("#stage [data-block-id]")].filter((n) => n.style.outline.includes("solid"))).toEqual([]);
      await broadcast({ s1, s2 }, ["s1", "s2"]);
    });

    // A label sits above its arrow's line: a link from below the arrow brings the label on screen too.
    it("pans a zoomed-in stage to bring a linked arrow's label on screen, not just its line", async () => {
      await broadcast({ s2: withProps(s2, "a1", { y1: 400, y2: 400 }) });
      await navigate("s2");
      const wrap = document.querySelector<HTMLElement>(".stage-wrap")!;
      Object.defineProperties(wrap, { clientWidth: { value: 1000, configurable: true }, clientHeight: { value: 200, configurable: true } });
      button("Show the whole slide").click();
      for (let i = 0; i < 4; i++) document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "=", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true }));
      expect(stageView().scale).toBe(1);
      wrap.dispatchEvent(new WheelEvent("wheel", { deltaY: 1000, bubbles: true, cancelable: true }));
      // Where slide y lands, from the stage's centre.
      const screenY = (y: number) => { const v = stageView(); return (y - 337.5) * v.scale + v.panY; };
      expect(screenY(400)).toBeLessThan(-100);
      // The label "next", as the browser lays it out (jsdom lays nothing out).
      Object.assign(SVGElement.prototype, { getBBox: () => ({ x: 285, y: 380, width: 30, height: 15 }) });
      try {
        expect(await navigate("s2#a1")).toBe(true);
      } finally {
        Reflect.deleteProperty(SVGElement.prototype, "getBBox");
      }
      expect(screenY(380)).toBeGreaterThanOrEqual(-100 + 24);
      expect(screenY(400)).toBeLessThanOrEqual(100 - 24);
      button("Show the whole slide").click();
      for (const size of ["clientWidth", "clientHeight"]) Reflect.deleteProperty(wrap, size);
      await broadcast({ s2 });
    });

    // The slide clips a label running off it: what it hides never pulls the stage off another block.
    it("brings on screen only as much of an arrow's label as the slide shows", async () => {
      const shapeRight = { ...s2, blocks: s2.blocks.map((b) => b.id === "sh1" ? { ...b, x: 840 } : b) };
      await broadcast({ s2: withProps(shapeRight, "a1", { x1: 20, y1: 100, x2: 120, y2: 100 }) });
      await navigate("s2");
      const wrap = document.querySelector<HTMLElement>(".stage-wrap")!;
      Object.defineProperties(wrap, { clientWidth: { value: 1000, configurable: true }, clientHeight: { value: 600, configurable: true } });
      button("Show the whole slide").click();
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "=", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true }));
      expect(stageView().scale).toBe(1);
      // Where slide x lands, from the stage's centre.
      const screenX = (x: number) => { const v = stageView(); return (x - 600) * v.scale + v.panX; };
      // Running off the slide's left edge, then wholly off it.
      for (const label of [{ x: -80, y: 100, width: 210, height: 15 }, { x: -200, y: 100, width: 50, height: 15 }]) {
        wrap.dispatchEvent(new WheelEvent("wheel", { deltaX: -1000, bubbles: true, cancelable: true }));
        Object.assign(SVGElement.prototype, { getBBox: () => label });
        try {
          expect(await navigate("s2#a1,sh1")).toBe(true);
        } finally {
          Reflect.deleteProperty(SVGElement.prototype, "getBBox");
        }
        // The arrow and the shape (x 840–940), inside the stage's 24px margin.
        expect(screenX(20)).toBeGreaterThanOrEqual(-500 + 24);
        expect(screenX(940)).toBeLessThanOrEqual(500 - 24);
      }
      button("Show the whole slide").click();
      for (const size of ["clientWidth", "clientHeight"]) Reflect.deleteProperty(wrap, size);
      await broadcast({ s2 });
    });

    // Partially off-slide blocks are clipped to the slide viewport so panTo reveals their visible span.
    it("clips partially off-slide blocks to the slide before panning a zoomed-in stage", async () => {
      const offSlide: Slide = {
        ...s2,
        blocks: [
          { id: "leftClip", type: "shape", x: -400, y: 100, w: 500, h: 100, props: {} },
          { id: "rightBox", type: "shape", x: 850, y: 100, w: 100, h: 100, props: {} },
        ],
      };
      await broadcast({ s2: offSlide });
      await navigate("s2");
      const wrap = document.querySelector<HTMLElement>(".stage-wrap")!;
      Object.defineProperties(wrap, { clientWidth: { value: 1000, configurable: true }, clientHeight: { value: 600, configurable: true } });
      button("Show the whole slide").click();
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "=", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true }));
      expect(stageView().scale).toBe(1);
      const screenX = (x: number) => { const v = stageView(); return (x - 600) * v.scale + v.panX; };
      wrap.dispatchEvent(new WheelEvent("wheel", { deltaX: -1000, bubbles: true, cancelable: true }));
      expect(await navigate("s2#leftClip,rightBox")).toBe(true);
      // Clipped visible span [0, 950] fits inside 1000px stage with 24px reveal margins on both sides.
      expect(screenX(0)).toBeGreaterThanOrEqual(-500 + 24);
      expect(screenX(950)).toBeLessThanOrEqual(500 - 24);
      button("Show the whole slide").click();
      for (const size of ["clientWidth", "clientHeight"]) Reflect.deleteProperty(wrap, size);
      await broadcast({ s2 });
    });

    // Last among the editing tests: it leaves the editor fitted to a stage of its own size.
    it("pans a zoomed-in stage to bring the block a link names on screen", async () => {
      await navigate("s1");
      const wrap = document.querySelector<HTMLElement>(".stage-wrap")!;
      Object.defineProperties(wrap, { clientWidth: { value: 1000, configurable: true }, clientHeight: { value: 600, configurable: true } });
      button("Show the whole slide").click();
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "=", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true }));
      wrap.dispatchEvent(new WheelEvent("wheel", { deltaX: -1000, deltaY: -1000, bubbles: true, cancelable: true }));
      const away = stageView();
      expect(away.scale).toBe(1);
      // i1 spans x 800–1000 of the slide: off the stage's right edge (500px from its centre).
      expect((1000 - 600) * away.scale + away.panX).toBeGreaterThan(500);
      expect(await navigate("s1#i1")).toBe(true);
      const shown = stageView();
      expect(shown.scale).toBe(1);
      expect((1000 - 600) * shown.scale + shown.panX).toBeLessThanOrEqual(500);
      expect((800 - 600) * shown.scale + shown.panX).toBeGreaterThanOrEqual(-500);
      button("Show the whole slide").click();
      delete (wrap as { clientWidth?: number }).clientWidth;
      delete (wrap as { clientHeight?: number }).clientHeight;
    });
  });

  describe("viewing", () => {
    beforeAll(async () => {
      await navigate("s1");
      key("e");
      await settle();
    });

    it("picks the block clicked, and clears the pick on a click on the slide's background", () => {
      click(onStage("t1").firstElementChild!);
      expect(onStage("t1").classList.contains("focus-pick")).toBe(true);
      expect(document.querySelectorAll(".focus-pick")).toHaveLength(1);
      expect(onStage("t1").querySelector("[contenteditable]")).toBeNull();
      expect(focused).toEqual({ anchor: "s1#t1", label: "Slide 1 › “old”", context: "old" });
      click(frame());
      expect(document.querySelector(".focus-pick")).toBeNull();
      expect(focused).toEqual(s1Focus);
      click(onStage("i1"));
      click(document.querySelector(".stage-wrap")!);
      expect(focused).toEqual(s1Focus);
    });

    it("picks an arrow by its line", async () => {
      await navigate("s2");
      click(onStage("a1").querySelector(".pick-hit")!);
      expect(onStage("a1").classList.contains("focus-pick")).toBe(true);
      expect(focused).toEqual({ anchor: "s2#a1", label: "Slide 2 › “next”", context: "next" });
    });

    // An empty logo slot (a blank wordmark) draws nothing while viewing: clicks and hover reach what is under it.
    it("lets the pointer through an empty logo slot while viewing, and keeps it selectable while editing", async () => {
      const slot = { id: "slot", type: "logo", x: 36, y: 204, w: 200, h: 60, props: { text: "" } };
      await broadcast({ s1: { ...s1, blocks: [...s1.blocks, slot] } });
      await navigate("s1");
      expect(onStage("slot").style.pointerEvents).toBe("none");
      expect(onStage("slot").textContent).toBe("");
      key("e");
      await settle();
      expect(onStage("slot").style.pointerEvents).toBe("");
      expect(onStage("slot").textContent).toBe("Add your logo");
      key("e");
      await settle();
      expect(onStage("slot").style.pointerEvents).toBe("none");
      await broadcast({ s1 });
    });

    // The stage clips the slide's edges: the view ring (8px off a block, its halo 4px beyond) comes in there.
    it("brings the view ring in from the slide's edges, inside a block that fills the slide", async () => {
      const image = s1.blocks.find((b) => b.id === "i1")!;
      const edge = { ...image, id: "edge", x: 4, y: 4, w: 1192, h: 667 }, full = { ...image, id: "full", x: 0, y: 0, w: 1200, h: 675 };
      await broadcast({ s1: { ...s1, blocks: [...s1.blocks, edge, full] } });
      expect(await navigate("s1#full")).toBe(true);
      // Untouched inside the slide; at its 4px margin, on the block's edge; filling it, 4px inside.
      for (const [id, inset] of [["i1", ""], ["edge", "0px"], ["full", "4px"]] as const) {
        expect(["t", "r", "b", "l"].map((side) => onStage(id).style.getPropertyValue(`--pick-${side}`))).toEqual([inset, inset, inset, inset]);
      }
      await broadcast({ s1 });
    });

    // A logo saved without a name shows the default one; emptied, it draws nothing, so a link to it lands on its slide.
    it("reports an unnamed logo by the name it shows, and a link to an emptied one as its slide", async () => {
      const logo = { id: "lg", type: "logo", x: 900, y: 500, w: 140, h: 40, props: {} };
      await broadcast({ s1: { ...s1, blocks: [...s1.blocks, logo] } });
      expect(await navigate("s1#lg")).toBe(true);
      expect(onStage("lg").textContent).toBe("Workspace");
      expect(focused).toEqual({ anchor: "s1#lg", label: "Slide 1 › “Workspace”", context: "Workspace" });
      // A collaborator empties it: the pick goes, and a link to it lands on the slide.
      await broadcast({ s1: { ...s1, blocks: [...s1.blocks, { ...logo, props: { text: "" } }] } });
      expect(document.querySelector(".focus-pick")).toBeNull();
      expect(focused).toEqual(s1Focus);
      expect(await navigate("s1#lg")).toBe(true);
      expect(document.querySelector(".focus-pick")).toBeNull();
      expect(focused).toEqual(s1Focus);
      // Editing, the empty slot shows, and a link selects it.
      key("e");
      await settle();
      expect(await navigate("s1#lg")).toBe(true);
      expect(onStage("lg").style.outline).toContain("solid");
      expect(focused?.anchor).toBe("s1#lg");
      key("e");
      await settle();
      await broadcast({ s1 });
    });

    it("shows and reports a card's eyebrow of 0, and an image's alt only with its picture", async () => {
      await broadcast({ s1: withProps(s1, "i1", { alt: true }), s2: withProps(s2, "c1", { eyebrow: 0 }) });
      expect(await navigate("s2#c1")).toBe(true);
      expect(onStage("c1").textContent).toBe("0RevenueUp 12%");
      expect(focused).toEqual({ anchor: "s2#c1", label: "Slide 2 › “0 Revenue Up 12%”", context: "0\nRevenue\nUp 12%" });
      expect(await navigate("s1#i1")).toBe(true);
      expect(onStage("i1").querySelector("img")!.getAttribute("alt")).toBe("true");
      expect(focused).toEqual({ anchor: "s1#i1", label: "Slide 1 › “true”", context: "true" });
      await broadcast({ s1: withProps(s1, "i1", { src: "", alt: 42 }) });
      expect(onStage("i1").textContent).toBe("No image");
      expect(focused).toEqual({ anchor: "s1#i1", label: "Slide 1 › Image", context: "Image (200×100)" });
      await broadcast({ s1, s2 });
    });

    it("picks the block a dragged text selection is in, with the words selected", async () => {
      await navigate("s1");
      selectText(textIn(onStage("t1")), 1, 3);
      click(onStage("h1"));
      expect(focused).toEqual({ anchor: "s1#t1", label: "Slide 1 › “old”", context: "ld" });
      expect(onStage("t1").classList.contains("focus-pick")).toBe(true);
      clearText();
      await vi.waitFor(() => expect(focused).toEqual({ anchor: "s1#t1", label: "Slide 1 › “old”", context: "old" }));
    });

    it("picks the block text is selected in, over an earlier pick", async () => {
      await navigate("s1#t1");
      selectText(textIn(onStage("h1")), 0, 2);
      expect(onStage("h1").classList).toContain("focus-pick");
      expect(onStage("t1").classList).not.toContain("focus-pick");
      await vi.waitFor(() => expect(focused).toEqual({ anchor: "s1#h1", label: "Slide 1 › “My title”", context: "My" }));
      clearText();
      await vi.waitFor(() => expect(focused).toEqual({ anchor: "s1#h1", label: "Slide 1 › “My title”", context: "My title" }));
    });

    it("picks every block a cross-block text selection covers and reopens all of them from the focus anchor", async () => {
      await navigate("s1");
      const r = document.createRange();
      r.setStart(textIn(onStage("t1")), 0);
      r.setEnd(textIn(onStage("h1")), 2);
      const sel = document.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      document.dispatchEvent(new Event("selectionchange"));
      expect(onStage("t1").classList).toContain("focus-pick");
      expect(onStage("l1").classList).toContain("focus-pick");
      expect(onStage("h1").classList).toContain("focus-pick");
      await vi.waitFor(() => expect(focused).toEqual({ anchor: "s1#t1,l1,h1", label: "Slide 1 › 3 blocks", context: "oldonetwoMy" }));
      const link = focused!.anchor;
      clearText();
      await navigate("s2");
      expect(await navigate(link)).toBe(true);
      expect(onStage("t1").classList).toContain("focus-pick");
      expect(onStage("l1").classList).toContain("focus-pick");
      expect(onStage("h1").classList).toContain("focus-pick");
      expect(focused).toEqual({ anchor: "s1#t1,l1,h1", label: "Slide 1 › 3 blocks", context: "Text: old\nBullet list: one two\nTitle: My title" });
      // A triple-click ending at offset 0 of the next block must not pull that block into the pick.
      const boundary = document.createRange();
      boundary.setStart(textIn(onStage("t1")), 0);
      boundary.setEnd(textIn(onStage("l1")), 0);
      sel.removeAllRanges();
      sel.addRange(boundary);
      document.dispatchEvent(new Event("selectionchange"));
      expect(onStage("t1").classList).toContain("focus-pick");
      expect(onStage("l1").classList).not.toContain("focus-pick");
      await vi.waitFor(() => expect(focused).toEqual({ anchor: "s1#t1", label: "Slide 1 › “old”", context: "old" }));
      clearText();
    });

    it("ignores non-rendered SVG metadata and CSS-hidden labels while keeping visible SVG text in anchor and context", async () => {
      const graphic = {
        id: "gfx", type: "svg", x: 50, y: 100, w: 120, h: 80,
        props: {
          markup: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">'
            + '<title>Hidden title</title><desc>Hidden desc</desc>'
            + '<defs><text>Hidden def</text><svg><text>Nested hidden</text></svg></defs>'
            + '<text style="display: none">Style display none</text>'
            + '<g style="display: none"><text>Group display none</text></g>'
            + '<text style="visibility: hidden">Style vis hidden</text>'
            + '<g style="visibility: hidden"><text>Inherited vis hidden</text></g>'
            + '<rect width="100" height="100"/></svg>',
        },
      };
      const labelled = {
        id: "lbl", type: "svg", x: 50, y: 200, w: 120, h: 80,
        props: {
          markup: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">'
            + '<title>Meta</title><defs><svg><text>Def only</text></svg></defs>'
            + '<text style="display: none">Skip me</text>'
            + '<text display="none" style="display: inline" x="10" y="20">Chart label</text>'
            + '<g visibility="hidden" style="visibility: hidden"><text style="visibility: visible" x="10" y="40">Shown</text></g></svg>',
        },
      };
      const slide: Slide = {
        id: "s1",
        background: s1.background,
        blocks: [
          { id: "start", type: "text", x: 50, y: 20, w: 200, h: 40, props: { text: "First" } },
          graphic,
          { id: "end", type: "text", x: 50, y: 300, w: 200, h: 40, props: { text: "Last" } },
        ],
      };
      try {
        await broadcast({ s1: slide });
        await navigate("s1");
        const sel = document.getSelection()!;
        const r1 = document.createRange();
        r1.setStart(textIn(onStage("start")), 0);
        r1.setEnd(textIn(onStage("end")), 4);
        sel.removeAllRanges();
        sel.addRange(r1);
        document.dispatchEvent(new Event("selectionchange"));
        expect(onStage("start").classList).toContain("focus-pick");
        expect(onStage("gfx").classList).not.toContain("focus-pick");
        expect(onStage("end").classList).toContain("focus-pick");
        await vi.waitFor(() => expect(focused).toEqual({ anchor: "s1#start,end", label: "Slide 1 › 2 blocks", context: "First\nLast" }));
        // An SVG block with visible <text> between start and end IS picked, with hidden/def text stripped from context.
        await broadcast({ s1: { ...slide, blocks: [slide.blocks[0]!, labelled, slide.blocks[2]!] } });
        const r2 = document.createRange();
        r2.setStart(textIn(onStage("start")), 0);
        r2.setEnd(textIn(onStage("end")), 4);
        sel.removeAllRanges();
        sel.addRange(r2);
        document.dispatchEvent(new Event("selectionchange"));
        expect(onStage("lbl").classList).toContain("focus-pick");
        await vi.waitFor(() => expect(focused).toEqual({ anchor: "s1#start,lbl,end", label: "Slide 1 › 3 blocks", context: "First\nChart label\nShown\nLast" }));
      } finally {
        clearText();
        await broadcast({ s1 });
      }
    });

    it("preserves line breaks in multi-part HTML blocks when a selection also crosses a filtered SVG", async () => {
      const slide: Slide = {
        id: "s1",
        background: s1.background,
        blocks: [
          { id: "c1", type: "card", x: 36, y: 20, w: 300, h: 200, props: { eyebrow: "Q3", title: "Revenue", body: "Up 12%" } },
          {
            id: "gfx", type: "svg", x: 50, y: 240, w: 120, h: 60,
            props: { markup: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><svg><text>DefOnly</text></svg></defs><rect width="100" height="100"/></svg>' },
          },
          { id: "end", type: "text", x: 50, y: 320, w: 200, h: 40, props: { text: "Last" } },
        ],
      };
      try {
        await broadcast({ s1: slide });
        await navigate("s1");
        const sel = document.getSelection()!;
        const r = document.createRange();
        r.setStart(textIn(onStage("c1")), 0);
        r.setEnd(textIn(onStage("end")), 4);
        sel.removeAllRanges();
        sel.addRange(r);
        document.dispatchEvent(new Event("selectionchange"));
        await vi.waitFor(() => expect(focused).toEqual({ anchor: "s1#c1,end", label: "Slide 1 › 2 blocks", context: "Q3\nRevenue\nUp 12%\nLast" }));
      } finally {
        clearText();
        await broadcast({ s1 });
      }
    });

    it("picks every block a link names, without starting to edit", async () => {
      expect(await navigate("s1#h1,t1,gone")).toBe(true);
      expect(document.getElementById("root")!.classList).not.toContain("editing");
      expect(onStage("h1").classList).toContain("focus-pick");
      expect(onStage("t1").classList).toContain("focus-pick");
      expect(document.querySelectorAll(".focus-pick")).toHaveLength(2);
      expect(focused).toEqual({ anchor: "s1#t1,h1", label: "Slide 1 › 2 blocks", context: "Text: old\nTitle: My title" });
      // Editing selects them all; a click picks just one again.
      key("e");
      expect(focused?.anchor).toBe("s1#t1,h1");
      key("Escape");
      key("e");
      await navigate("s1#h1,t1");
      click(onStage("t1"));
      expect(document.querySelectorAll(".focus-pick")).toHaveLength(1);
      expect(focused?.anchor).toBe("s1#t1");
    });

    it("reports a link's spot once, after the stage shows it, never with the last slide's selected text", async () => {
      await navigate("s1");
      selectText(textIn(onStage("t1")), 0, 2);
      const before = reports.length;
      expect(await navigate("s2#c1")).toBe(true);
      expect(reports.slice(before)).toEqual([{ anchor: "s2#c1", label: "Slide 2 › “Q3 Revenue Up 12%”", context: "Q3\nRevenue\nUp 12%" }]);
      clearText();
    });

    it("picks and flashes the block a link names; another slide drops the pick", async () => {
      expect(await navigate("s2#c1")).toBe(true);
      expect(onStage("c1").classList).toContain("focus-pick");
      expect(onStage("c1").classList).toContain("focus-flash");
      expect(focused?.anchor).toBe("s2#c1");
      key("ArrowRight");
      expect(document.querySelector(".focus-pick")).toBeNull();
      expect(focused).toEqual(s1Focus);
    });

    it("never draws the pick on thumbnails", async () => {
      await navigate("s1#t1");
      expect(document.querySelectorAll(".focus-pick")).toHaveLength(1);
      expect(document.querySelector(".slide-list .focus-pick, #printDeck .focus-pick")).toBeNull();
    });

    it("previews a pick on hover while viewing, never while presenting", async () => {
      await navigate("s1");
      expect(frame().classList).toContain("view-pick");
      key("f");
      expect(frame().classList).not.toContain("view-pick");
      key("Escape");
      expect(frame().classList).toContain("view-pick");
    });

    it("makes the pick the selection on entering edit mode, and drops it on leaving or presenting", async () => {
      await navigate("s1#t1");
      key("e");
      expect(focused?.anchor).toBe("s1#t1");
      expect(onStage("t1").style.outline).toContain("solid");
      key("Escape");
      key("e");
      expect(focused).toEqual(s1Focus);
      await navigate("s1#t1");
      key("f");
      expect(document.querySelector(".focus-pick")).toBeNull();
      expect(focused).toEqual(s1Focus);
      click(onStage("t1"));
      expect(focused).toEqual(s1Focus);
      key("Escape");
    });

    it("drops the pick when a remote change deletes its block", async () => {
      await navigate("s1#t1");
      await broadcast({ s1: without(s1, "t1") });
      expect(document.querySelector(".focus-pick")).toBeNull();
      expect(focused).toEqual(s1Focus);
      await broadcast({ s1 });
    });

    it("follows a re-read deck: the picked block's new words, then its removal", async () => {
      await navigate("s1#t1");
      await reread([{ ...s1, blocks: s1.blocks.map((b) => b.id === "t1" ? { ...b, props: { text: "renamed" } } : b) }, s2]);
      expect(focused).toEqual({ anchor: "s1#t1", label: "Slide 1 › “renamed”", context: "renamed" });
      expect(onStage("t1").classList).toContain("focus-pick");
      await reread([without(s1, "t1"), s2]);
      expect(focused).toEqual(s1Focus);
      expect(document.querySelector(".focus-pick")).toBeNull();
      await reread(deck.slides);
    });

    it("drops a pick whose slide is deleted, though the next slide has a block of that id", async () => {
      await broadcast({ s2: s2Shared });
      await navigate("s1#t1");
      await broadcast({ s2: s2Shared, s3 }, ["s2", "s3"]);
      expect(focused).toEqual(s2Alone);
      expect(document.querySelector(".focus-pick")).toBeNull();
      // The same, when the deck is re-read.
      await reread([s1, s2Shared, s3]);
      await navigate("s1#t1");
      await reread([s2Shared, s3]);
      expect(focused).toEqual(s2Alone);
      expect(document.querySelector(".focus-pick")).toBeNull();
      await reread(deck.slides);
    });

    it("rings the exact block named, whatever its id", async () => {
      const text = (id: string, y: number) => ({ ...structuredClone(s1.blocks[0]!), id, y });
      await broadcast({ z: { ...s1, id: "z", blocks: [text("\uFFFD", 100), text("\u0000", 300)] } }, ["s1", "s2", "z"]);
      expect(await navigate("z#%00")).toBe(true);
      expect([...document.querySelectorAll<HTMLElement>("#stage .focus-pick")].map((n) => n.dataset.blockId)).toEqual(["\u0000"]);
      expect(await navigate("z#\uFFFD")).toBe(true);
      expect([...document.querySelectorAll<HTMLElement>("#stage .focus-pick")].map((n) => n.dataset.blockId)).toEqual(["\uFFFD"]);
      await broadcast({ s1, s2 }, ["s1", "s2"]);
    });

    it("reports nothing on a deck of one slide until something is picked", async () => {
      await navigate("s1");
      await broadcast({}, ["s1"]);
      expect(focused).toBeNull();
      click(onStage("t1"));
      expect(focused?.anchor).toBe("s1#t1");
      await broadcast({ s2 }, ["s1", "s2"]);
    });

    it("ignores arbitrary data-block-id attributes inside imported SVG descendants", async () => {
      const spoofSvg = {
        id: "svg1", type: "svg", x: 50, y: 50, w: 200, h: 200,
        props: { markup: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g data-block-id="a1"><rect width="100" height="100"/></g></svg>' },
      };
      const slideWithSpoof: Slide = { ...s2, blocks: [spoofSvg, ...s2.blocks] };
      await broadcast({ s2: slideWithSpoof });
      expect(await navigate("s2#a1")).toBe(true);
      // Arrow a1's own stage root (direct child of .slide-frame) gets the focus pick, not the SVG descendant.
      const picked = [...document.querySelectorAll<HTMLElement>("#stage .focus-pick")];
      expect(picked).toHaveLength(1);
      expect(picked[0]!.parentElement).toBe(frame());
      expect(picked[0]!.dataset.blockId).toBe("a1");
      // Clicking inside the spoofed <g data-block-id="a1"> picks the owning SVG block `svg1`, not `a1`.
      const spoofedChild = onStage("svg1").querySelector<Element>('g[data-block-id="a1"] rect')!;
      click(spoofedChild);
      expect(focused?.anchor).toBe("s2#svg1");
      await broadcast({ s2 });
    });

    it("sets --pick-color on low-contrast orange/red slides and pins default focus ring to fixed slide accent", async () => {
      await navigate("s1");
      expect(frame().style.getPropertyValue("--pick-color")).toBe("");
      const css = [...document.querySelectorAll("style")].map((s) => s.textContent).join("\n");
      expect(css).toContain("var(--pick-color, #e1632e)");
      expect(css).not.toContain("var(--pick-color, var(--accent))");
      await broadcast({ s1: { ...s1, background: { color: "#F6821F", inset: false, coverOrange: true } } });
      expect(frame().style.getPropertyValue("--pick-color")).toBe("#111111");
      await broadcast({ s1: { ...s1, background: { color: "#C0392B", inset: false } } });
      expect(frame().style.getPropertyValue("--pick-color")).toBe("#FFFFFF");
      await broadcast({ s1 });
      expect(frame().style.getPropertyValue("--pick-color")).toBe("");
    });
  });
});
