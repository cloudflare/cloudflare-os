// The editor's handling of HTML it did not write: blocks from the server (a collaborator's or an
// agent's) reach the DOM only through the editor's scrubbing. client.ts is a gadget entry, so it
// is started once, with main(), against a fake `gadget` stub and host, and driven through them.
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { GadgetFocus, GadgetHost } from "@gadgets/bundled-blueprints/libraries/ui/client";
import type { ApplyOperationResult, BlockUpsert, DocSettings, DocumentEvent, GadgetStub, Operation, StoredBlock, SubscribeSnapshot, SubscriberCallbacks } from "../files/lib/protocol.ts";

const HOSTILE = '<p id="addEventListener" name="createElement">Hi<img name="getElementById" src="data:image/png;base64,AA" data-reencode="" onerror="alert(1)"><noscript>&lt;img src=x onerror=alert(1)&gt;</noscript><template><b>t</b></template></p>';

let subscriber: SubscriberCallbacks;
const editor = () => document.querySelector<HTMLElement>(".editor")!;
// The text `html` reads as.
const plainText = (html: string) => Object.assign(document.createElement("template"), { innerHTML: html }).content.textContent;
// The page's block ids, in order; a collaborator's operation.
const pageIds = () => Array.from(editor().children, (n) => n.getAttribute("data-block-id")!);
const remoteOperation = (revision: number, upserts: StoredBlock[], deletedIds: string[], order: string[]) =>
  subscriber.operation({ type: "operation", senderId: "someone", revision, title: "Doc", lastModified: 0, upserts, deletedIds, order });
// The same, through the block API.
const agentOperation = (revision: number, upserts: StoredBlock[], order: string[]) =>
  subscriber.operation({ type: "operation", senderId: "agent", revision, title: "Doc", lastModified: 0, upserts, deletedIds: [], order });
// 2,000 new paragraphs, as a collaborator's paste brings them: ids `${prefix}0`, `${prefix}1`, ...
const pastedBlocks = (prefix: string): StoredBlock[] => Array.from({ length: 2000 }, (_, i) => ({ id: `${prefix}${i}`, html: `<p>Pasted ${i}</p>`, version: 1 }));
// A CSS transition of `propertyName` ending on `target` (jsdom runs none).
const transitionEnded = (target: Element, propertyName: string) =>
  target.dispatchEvent(Object.assign(new Event("transitionend", { bubbles: true }), { propertyName }));
// The host: what the page was asked to return to (the editor opens at the first block), and
// what it said when it got there.
const host = {
  reportFocus: vi.fn((_focus: GadgetFocus | null) => {}),
  onNavigate: vi.fn(async (navigate: (anchor: unknown) => boolean | Promise<boolean>) => {
    navigateTo = navigate;
    boot = { ...boot, restored: await navigate("block/b1") };
  }),
} satisfies GadgetHost;
let navigateTo: (anchor: unknown) => boolean | Promise<boolean>;
// How the boot went, noted before each test's mocks are cleared.
let boot: { restored?: boolean; subscribed?: number; scrolls?: unknown[][]; reports?: unknown[][] } = {};

beforeAll(async () => {
  Object.assign(globalThis, {
    matchMedia: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }),
  });
  Element.prototype.scrollIntoView = vi.fn();
  const snapshot: SubscribeSnapshot = {
    revision: 1, title: "Doc", lastModified: 0, settings: { font: "sans", wide: false },
    blocks: [{ id: "b1", html: HOSTILE, version: 1 }],
  };
  const gadget: Partial<GadgetStub> = {
    subscribe: vi.fn(async (callbacks: SubscriberCallbacks) => { subscriber = callbacks; return snapshot; }),
    getSettings: vi.fn(async () => snapshot.settings),
    applyOperation: vi.fn(async (op: Operation) => ({
      status: "applied" as const,
      revision: Math.max(2, op.baseRevision ?? 0),
      conflicts: [],
      upserts: (op.upserts ?? []).map((b) => ({ id: b.id, html: b.html, version: b.baseVersion + 1 })),
      deletedIds: (op.deletes ?? []).map((d) => d.id),
      order: op.order,
    })),
  };
  // Where the tests below reach it.
  Object.assign(globalThis, { gadget });
  // Not a literal specifier, so this Node-typed program does not type-check the entry under Node's
  // timer types; tsconfig.client.json checks it under the DOM's.
  const entry = "../files/client.ts";
  const client = await import(/* @vite-ignore */ entry) as { default: { main(gadget: GadgetStub, host?: GadgetHost): Promise<void> } };
  await client.default.main(gadget as GadgetStub, host);
  boot = { ...boot, subscribed: vi.mocked(gadget.subscribe!).mock.calls.length, scrolls: [...vi.mocked(Element.prototype.scrollIntoView).mock.calls], reports: [...host.reportFocus.mock.calls] };
});

describe("starting", () => {
  // The anchor is shown as the first snapshot lands, by the same connection the page then keeps.
  it("opens at the spot the host returns to, connecting once", () => {
    expect(boot).toEqual({
      restored: true,
      subscribed: 1,
      scrolls: [[{ behavior: "auto", block: "center" }]],
      reports: [[{ anchor: "block/b1", label: "“Hi”", context: "Hi" }]],
    });
  });
});

function expectScrubbed(block: Element | null) {
  expect(block).not.toBeNull();
  for (const node of [block!, ...block!.querySelectorAll("*")]) {
    expect(node.hasAttribute("id")).toBe(false);
    expect(node.hasAttribute("name")).toBe(false);
    expect(node.hasAttribute("onerror")).toBe(false);
    expect(node.hasAttribute("data-reencode")).toBe(false);
  }
  expect(block!.querySelector("noscript, template")).toBeNull();
}

describe("blocks from the server", () => {
  it("strip naming attributes, handlers, the re-encode mark, <noscript> and <template> from a loaded block", () => {
    const block = editor().querySelector('[data-block-id="b1"]');
    expectScrubbed(block);
    expect(block!.textContent).toBe("Hi");
    expect(block!.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AA");
  });

  it("strip the same from a block a live operation brings in", () => {
    const event: DocumentEvent = {
      type: "operation", senderId: "someone", revision: 2, title: "Doc", lastModified: 0,
      upserts: [{ id: "b2", html: HOSTILE.replace("Hi", "Live"), version: 1 }], deletedIds: [], order: ["b1", "b2"],
    };
    subscriber.operation(event);
    const block = editor().querySelector('[data-block-id="b2"]');
    expectScrubbed(block);
    expect(block!.textContent).toBe("Live");
  });
});

describe("saving", () => {
  // A block deleted here while its save was in flight, and changed by someone else meanwhile,
  // comes back from the conflict where the server has it, not at the end of the document.
  it("puts a block a stale conflict brings back in its place", async () => {
    subscriber.operation({
      type: "operation", senderId: "someone", revision: 3, title: "Doc", lastModified: 0,
      upserts: [{ id: "b3", html: "<p>three</p>", version: 1 }], deletedIds: [], order: ["b1", "b2", "b3"],
    });
    const applyOperation = vi.mocked((globalThis as unknown as { gadget: GadgetStub }).gadget.applyOperation);
    applyOperation.mockImplementationOnce(async () => {
      editor().querySelector('[data-block-id="b2"]')!.remove();
      return { status: "conflict", revision: 4, conflicts: [{ id: "b2", html: "<p>theirs</p>", version: 2 }] };
    });
    editor().querySelector('[data-block-id="b2"]')!.textContent = "mine";
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalled());
    await vi.waitFor(() => expect(editor().querySelector('[data-block-id="b2"]')?.textContent).toBe("theirs"));
    expect(Array.from(editor().children, (n) => n.getAttribute("data-block-id"))).toEqual(["b1", "b2", "b3"]);
  });

  // Too large to store, a save is refused rather than failed: the page says so and keeps editing,
  // without sending the same save again, until a change of the page saves.
  it("says a save was refused as too large, keeps editing, and saves once the page changes", async () => {
    remoteOperation(5, [{ id: "big", html: "<p>small</p>", version: 1 }], [], [...pageIds(), "big"]);
    const applyOperation = vi.mocked((globalThis as unknown as { gadget: GadgetStub }).gadget.applyOperation);
    const status = document.querySelector<HTMLElement>(".bar .status")!, block = editor().querySelector('[data-block-id="big"]')!;
    const reason = "The document is too large to save: it would hold more than 24 MiB. Remove or shrink some content or images first.";
    applyOperation.mockClear();
    applyOperation.mockResolvedValueOnce({ status: "rejected", revision: 5, order: pageIds(), conflicts: [], reason });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      block.textContent = "huge";
      window.dispatchEvent(new Event("pagehide"));
      await vi.waitFor(() => expect(status.textContent).toBe("Too large to save · remove content"));
      expect(status.title).toBe(reason);
      // Past the wait after which failing saves pause editing.
      await vi.advanceTimersByTimeAsync(20e3);
      expect(applyOperation).toHaveBeenCalledTimes(1);
      expect(editor().contentEditable).toBe("true");
      expect(document.body.classList.contains("doc-paused")).toBe(false);
      expect(status.textContent).toBe("Too large to save · remove content");

      applyOperation.mockImplementationOnce(async ({ upserts = [], order }) => ({ status: "applied", revision: 6, conflicts: [], upserts: upserts.map(({ id, html }) => ({ id, html, version: 2 })), deletedIds: [], order }));
      block.textContent = "smaller";
      window.dispatchEvent(new Event("pagehide"));
      await vi.waitFor(() => expect(status.textContent).toBe("Saved"));
      expect(applyOperation).toHaveBeenCalledTimes(2);
      expect(applyOperation.mock.calls[1]![0].upserts).toEqual([expect.objectContaining({ id: "big", html: expect.stringContaining(">smaller<") })]);
      expect(status.title).toBe("");
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  // A collaborator's deletion can make room: the refused save goes again then, not on any change of theirs.
  it("sends a save refused as too large again once a collaborator shrinks the document", async () => {
    remoteOperation(7, [{ id: "big2", html: "<p>draft</p>", version: 1 }, { id: "spare", html: "<p>spare words</p>", version: 1 }], [], [...pageIds(), "big2", "spare"]);
    const applyOperation = vi.mocked((globalThis as unknown as { gadget: GadgetStub }).gadget.applyOperation);
    const status = document.querySelector<HTMLElement>(".bar .status")!;
    applyOperation.mockClear();
    applyOperation.mockResolvedValueOnce({ status: "rejected", revision: 7, order: pageIds(), conflicts: [], reason: "The document is too large to save: it would hold more than 24 MiB." });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      editor().querySelector('[data-block-id="big2"]')!.textContent = "huge draft";
      window.dispatchEvent(new Event("pagehide"));
      await vi.waitFor(() => expect(status.textContent).toBe("Too large to save · remove content"));
      remoteOperation(8, [{ id: "extra", html: "<p>more</p>", version: 1 }], [], [...pageIds(), "extra"]);
      await vi.advanceTimersByTimeAsync(5e3);
      expect(applyOperation).toHaveBeenCalledTimes(1);

      applyOperation.mockImplementationOnce(async ({ upserts = [], order }) => ({ status: "applied", revision: 10, conflicts: [], upserts: upserts.map(({ id, html }) => ({ id, html, version: 2 })), deletedIds: [], order }));
      remoteOperation(9, [], ["spare"], pageIds().filter((id) => id !== "spare"));
      await vi.waitFor(() => expect(status.textContent).toBe("Saved"));
      expect(applyOperation).toHaveBeenCalledTimes(2);
      expect(applyOperation.mock.calls[1]![0].upserts).toEqual([expect.objectContaining({ id: "big2", html: expect.stringContaining(">huge draft<") })]);
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });
});

describe("editing", () => {
  let revision = 10;
  const show = (id: string, html: string) => {
    const order = [...Array.from(editor().children, (n) => n.getAttribute("data-block-id")!), id];
    subscriber.operation({ type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0, upserts: [{ id, html, version: 1 }], deletedIds: [], order });
    return editor().querySelector<HTMLElement>(`[data-block-id="${id}"]`)!;
  };
  // The editor acts on the selection only while it has focus.
  const select = (node: Node, start: number, end = start) => {
    if (editor().tabIndex < 0) editor().tabIndex = 0;
    editor().focus();
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  };
  const press = (init: KeyboardEventInit) => editor().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, metaKey: true, ctrlKey: true, ...init }));

  it("clears formatting from the selected words only", () => {
    const block = show("f1", '<p><span class="tc-red">one two three</span></p>');
    select(block.querySelector("span")!.firstChild!, 4, 7);
    press({ key: "\\", code: "Backslash" });
    expect(block.innerHTML).toBe('<span class="tc-red">one </span>two<span class="tc-red"> three</span>');
    expect(getSelection()!.toString()).toBe("two");
  });

  it("undoes ticking a to-do item", () => {
    const block = show("t1", '<ul class="checklist"><li>Task</li></ul>');
    const li = block.querySelector("li")!;
    select(li.firstChild!, 2);
    press({ key: "Enter" });
    expect(li.getAttribute("data-checked")).toBe("true");
    press({ key: "z" });
    expect(li.hasAttribute("data-checked")).toBe(false);
    press({ key: "z", shiftKey: true });
    expect(li.getAttribute("data-checked")).toBe("true");
  });

  it("takes inline code off the selected words only, undoably", () => {
    const block = show("c1", "<p><code>one two three</code></p>");
    select(block.querySelector("code")!.firstChild!, 4, 7);
    press({ key: "e" });
    expect(block.innerHTML).toBe("<code>one </code>two<code> three</code>");
    expect(getSelection()!.toString()).toBe("two");
    press({ key: "z" });
    expect(block.innerHTML).toBe("<code>one two three</code>");
    press({ key: "z", shiftKey: true });
    expect(block.innerHTML).toBe("<code>one </code>two<code> three</code>");
  });

  // Next to other code too: the browser's undo of an insertHTML the editor rewrote left the words twice.
  it("makes the selected words inline code, undoably", () => {
    const block = show("c2", "<p>x <code>one</code> two</p>");
    select(block.lastChild!, 1, 4);
    press({ key: "e" });
    expect(block.innerHTML).toBe("x <code>one</code> <code>two</code>");
    expect(getSelection()!.toString()).toBe("two");
    press({ key: "z" });
    expect(block.innerHTML).toBe("x <code>one</code> two");
    press({ key: "z", shiftKey: true });
    expect(block.innerHTML).toBe("x <code>one</code> <code>two</code>");
  });

  // A cell or list item holds the code, never the table or list: a selection across two is left alone.
  // So is one across a soft line break, whose lines the code would join, or a picture, which it would drop.
  it("makes no inline code of a selection across cells, list items, lines or pictures", () => {
    for (const [id, html] of [
      ["c3", "<table><tbody><tr><td>one</td><td>two</td></tr></tbody></table>"], ["c4", "<ul><li>one</li><li>two</li></ul>"], ["c5", "<p>one<br>two</p>"],
      ["c6", '<p>one<img class="doc-image" src="data:image/png;base64,AA" alt="shot">two</p>'],
    ]) {
      const block = show(id!, html!);
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      const first = walker.nextNode()!;
      let last = first;
      while (walker.nextNode()) last = walker.currentNode;
      select(first, 1);
      getSelection()!.getRangeAt(0).setEnd(last, 2);
      const before = block.innerHTML;
      press({ key: "e" });
      expect(block.innerHTML).toBe(before);
    }
  });
});

describe("a save in flight", () => {
  // The agent's version can already include this page's save while the reply is still on its
  // way: it must not be merged against the version before the save, or the saved words repeat.
  it("applies a newer remote version against the save it includes", async () => {
    subscriber.operation({ type: "operation", senderId: "someone", revision: 20, title: "Doc", lastModified: 0, upserts: [{ id: "r1", html: "<p>foo</p>", version: 1 }], deletedIds: [], order: [...Array.from(editor().children, (n) => n.getAttribute("data-block-id")!), "r1"] });
    const block = editor().querySelector('[data-block-id="r1"]')!;
    const applyOperation = vi.mocked((globalThis as unknown as { gadget: GadgetStub }).gadget.applyOperation);
    let reply!: () => void;
    applyOperation.mockImplementationOnce(() => new Promise((resolve) => {
      reply = () => resolve({ status: "applied", revision: 21, conflicts: [], upserts: [{ id: "r1", html: "<p>foo A</p>", version: 2 }] });
    }));
    block.textContent = "foo A";
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(reply).toBeDefined());
    subscriber.operation({ type: "operation", senderId: "agent", revision: 22, title: "Doc", lastModified: 0, upserts: [{ id: "r1", html: "<p>bar A</p>", version: 3 }], deletedIds: [], order: Array.from(editor().children, (n) => n.getAttribute("data-block-id")!) });
    reply();
    await vi.waitFor(() => expect(editor().querySelector('[data-block-id="r1"]')?.textContent).toBe("bar A"));
  });

  // The server applied the save but its reply was lost with the connection, and an agent edited
  // the block: after the failure, or while the save was in flight (its event then held for the
  // reply). On reconnect the snapshot names the save as this page's last: the saved words are not
  // merged in a second time.
  it.each([[false, 23], [true, 26]])("takes a save whose reply was lost as applied, once the reconnect's snapshot says so (agent's edit seen first: %s)", async (heldFirst, rev) => {
    const { gadget } = globalThis as unknown as { gadget: GadgetStub };
    const id = `lr${rev}`, ids = () => Array.from(editor().children, (n) => n.getAttribute("data-block-id")!);
    const agentEdit = { id, html: "<p>bar A</p>", version: 3 };
    subscriber.operation({ type: "operation", senderId: "someone", revision: rev, title: "Doc", lastModified: 0, upserts: [{ id, html: "<p>foo</p>", version: 1 }], deletedIds: [], order: [...ids(), id] });
    const block = editor().querySelector(`[data-block-id="${id}"]`)!;
    let seq: number | undefined;
    vi.mocked(gadget.applyOperation).mockImplementationOnce(async (operation) => {
      seq = operation.seq;
      if (heldFirst) subscriber.operation({ type: "operation", senderId: "agent", revision: rev + 1, title: "Doc", lastModified: 0, upserts: [agentEdit], deletedIds: [], order: ids() });
      (subscriber as SubscriberCallbacks & Disposable)[Symbol.dispose]();
      throw new Error("connection lost");
    });
    vi.mocked(gadget.subscribe).mockImplementationOnce(async (callbacks) => {
      subscriber = callbacks;
      // The other blocks as the page has them; the saved one as the agent left it.
      const blocks = ids().map((b) => b === id ? agentEdit : { id: b, html: editor().querySelector(`[data-block-id="${b}"]`)!.outerHTML, version: 50 });
      return { revision: rev + 2, title: "Doc", lastModified: 0, settings: { font: "sans", wide: false }, lastSave: { seq: seq!, versions: [[id, 2]] }, blocks };
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      block.textContent = "foo A";
      window.dispatchEvent(new Event("pagehide"));
      await vi.waitFor(() => expect(vi.mocked(gadget.subscribe).mock.results.at(-1)?.type).toBe("return"));
      await vi.waitFor(() => expect(editor().querySelector(`[data-block-id="${id}"]`)?.textContent).toBe("bar A"));
    } finally { error.mockRestore(); }
  });
});

describe("menus", () => {
  it("are driven from the keyboard", () => {
    const align = document.querySelector<HTMLButtonElement>(".tb.align")!;
    align.focus();
    align.click();
    const rows = () => Array.from(document.querySelectorAll<HTMLElement>('.pop [role="menuitemradio"]'));
    expect(rows()).toHaveLength(4);
    const key = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    key("ArrowDown");
    expect(document.activeElement).toBe(rows()[0]);
    key("ArrowUp");
    expect(document.activeElement).toBe(rows()[3]);
    const picked = vi.fn();
    rows()[3].addEventListener("click", picked);
    key("Enter");
    expect(picked).toHaveBeenCalled();
  });
});

describe("block order", () => {
  // The server took a move whose reply was lost, and another writer then moved a block. On
  // reconnect the snapshot names the save as this page's last: its order was taken, and the other
  // writer's later move stands rather than being saved over.
  it("takes a move whose reply was lost as applied, keeping a later move made elsewhere", async () => {
    const { gadget } = globalThis as unknown as { gadget: GadgetStub };
    const ids = () => Array.from(editor().children, (n) => n.getAttribute("data-block-id")!);
    const others = ids();
    const blocks = ["lm1", "lm2", "lm3"].map((id) => ({ id, html: `<p>${id}</p>`, version: 1 }));
    subscriber.operation({ type: "operation", senderId: "someone", revision: 29, title: "Doc", lastModified: 0, upserts: blocks, deletedIds: [], order: [...others, "lm1", "lm2", "lm3"] });
    let seq: number | undefined;
    vi.mocked(gadget.applyOperation).mockImplementationOnce(async (operation) => {
      seq = operation.seq;
      (subscriber as SubscriberCallbacks & Disposable)[Symbol.dispose]();
      throw new Error("connection lost");
    });
    vi.mocked(gadget.subscribe).mockImplementationOnce(async (callbacks) => {
      subscriber = callbacks;
      const byId = new Map(blocks.map((b) => [b.id, b]));
      const server = [...others, "lm2", "lm1", "lm3"].map((id) => byId.get(id) ?? { id, html: editor().querySelector(`[data-block-id="${id}"]`)!.outerHTML, version: 50 });
      return { revision: 29, title: "Doc", lastModified: 0, settings: { font: "sans", wide: false }, lastSave: { seq: seq!, versions: [] }, blocks: server };
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const m3 = editor().querySelector('[data-block-id="lm3"]')!;
      m3.after(m3.previousElementSibling!);
      vi.mocked(gadget.applyOperation).mockClear();
      window.dispatchEvent(new Event("pagehide"));
      await vi.waitFor(() => expect(vi.mocked(gadget.subscribe).mock.results.at(-1)?.type).toBe("return"));
      await vi.waitFor(() => expect(ids().slice(-3)).toEqual(["lm2", "lm1", "lm3"]));
      window.dispatchEvent(new Event("pagehide"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Only the lost save: nothing after the reconnect, automatic or flushed.
      expect(gadget.applyOperation).toHaveBeenCalledTimes(1);
    } finally { error.mockRestore(); }
  });

  // A save's reply confirms the order as of its revision; a live event from a later revision that
  // arrived first must keep its order, or a later move of the new block is never saved.
  it("keeps a newer event's order over an older save reply", async () => {
    const ids = () => Array.from(editor().children, (n) => n.getAttribute("data-block-id")!);
    const applyOperation = vi.mocked((globalThis as unknown as { gadget: GadgetStub }).gadget.applyOperation);
    let reply!: () => void;
    applyOperation.mockImplementationOnce((op) => new Promise((resolve) => {
      const upserts = (op.upserts ?? []).map((b) => ({ id: b.id, html: b.html, version: b.baseVersion + 1 }));
      reply = () => resolve({ status: "applied", revision: 30, conflicts: [], upserts, order: op.order });
    }));
    editor().firstElementChild!.append(" edited");
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(reply).toBeDefined());
    subscriber.operation({ type: "operation", senderId: "someone", revision: 31, title: "Doc", lastModified: 0, upserts: [{ id: "o1", html: "<p>new</p>", version: 1 }], deletedIds: [], order: [...ids(), "o1"] });
    reply();
    await vi.waitFor(() => expect(applyOperation.mock.results.at(-1)?.type).toBe("return"));
    await Promise.resolve();
    const moved = editor().querySelector('[data-block-id="o1"]')!;
    editor().prepend(moved);
    applyOperation.mockClear();
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalled());
    expect(applyOperation.mock.calls[0]![0].order?.[0]).toBe("o1");
  });
});

// The editor's saves; the sync status. A reply refusing a save as too large, or taking it at `revision`.
const saveCalls = () => vi.mocked((globalThis as unknown as { gadget: GadgetStub }).gadget.applyOperation);
const syncStatus = () => document.querySelector<HTMLElement>(".bar .status")!;
const refusedReply = (revision: number): ApplyOperationResult => ({ status: "rejected", revision, order: pageIds(), conflicts: [], reason: "The document is too large to save: it would hold more than 24 MiB." });
const appliedReply = (revision: number) => async ({ upserts = [], order }: Operation): Promise<ApplyOperationResult> =>
  ({ status: "applied", revision, conflicts: [], upserts: upserts.map(({ id, html }) => ({ id, html, version: revision })), deletedIds: [], order });
// Edits block `id`, which the server then refuses; `whileSaving` runs before the refusal comes.
async function refuseSave(id: string, revision: number, whileSaving = () => {}) {
  const reply = Promise.withResolvers<void>();
  saveCalls().mockClear();
  saveCalls().mockImplementationOnce(async () => { await reply.promise; return refusedReply(revision); });
  editor().querySelector(`[data-block-id="${id}"]`)!.textContent = "huge draft";
  window.dispatchEvent(new Event("pagehide"));
  await vi.waitFor(() => expect(saveCalls()).toHaveBeenCalledTimes(1));
  whileSaving();
  reply.resolve();
  await vi.waitFor(() => expect(syncStatus().textContent).toBe("Too large to save · remove content"));
}
// The page then saves its draft once more, which the server takes.
async function savedAgain(id: string) {
  await vi.waitFor(() => expect(syncStatus().textContent).toBe("Saved"));
  expect(saveCalls()).toHaveBeenCalledTimes(2);
  expect(saveCalls().mock.calls[1]![0].upserts).toEqual([expect.objectContaining({ id, html: expect.stringContaining(">huge draft<") })]);
}

// A save refused as too large goes again by itself once a collaborator's change makes room.
describe("a save refused as too large", () => {
  // The deletion's event came while the save was out, before the page knew it would be refused.
  it("goes again when a collaborator's change came while it was being refused", async () => {
    remoteOperation(32, [{ id: "qa", html: "<p>draft</p>", version: 1 }, { id: "qs", html: "<p>spare</p>", version: 1 }], [], [...pageIds(), "qa", "qs"]);
    await refuseSave("qa", 32, () => {
      remoteOperation(33, [], ["qs"], pageIds().filter((id) => id !== "qs"));
      saveCalls().mockImplementationOnce(appliedReply(34));
    });
    await savedAgain("qa");
  });

  // As many characters, fewer bytes.
  it("goes again when a collaborator's change makes text take fewer bytes", async () => {
    remoteOperation(35, [{ id: "qb", html: "<p>draft</p>", version: 1 }, { id: "qw", html: "<p>中中中中</p>", version: 1 }], [], [...pageIds(), "qb", "qw"]);
    await refuseSave("qb", 35);
    saveCalls().mockImplementationOnce(appliedReply(37));
    remoteOperation(36, [{ id: "qw", html: "<p>abcd</p>", version: 2 }], [], pageIds());
    await savedAgain("qb");
  });

  // setDocument replaces the document: its snapshot can make room too.
  it("goes again when a snapshot of a replaced document makes room", async () => {
    remoteOperation(38, [{ id: "qc", html: "<p>draft</p>", version: 1 }, { id: "qd", html: `<p>${"spare ".repeat(200)}</p>`, version: 1 }], [], [...pageIds(), "qc", "qd"]);
    await refuseSave("qc", 38);
    saveCalls().mockImplementationOnce(appliedReply(40));
    // The other blocks as they were (version 0: no newer than what the page has).
    const blocks = pageIds().filter((id) => id !== "qd").map((id) => id === "qc" ? { id, html: "<p>draft</p>", version: 1 } : { id, html: editor().querySelector(`[data-block-id="${id}"]`)!.outerHTML, version: 0 });
    subscriber.operation({ type: "snapshot", senderId: "agent", document: { revision: 39, title: "Doc", lastModified: 0, blocks } });
    await savedAgain("qc");
  });

  // As many UTF-8 bytes, but no character over 0xFF left, so half the size as a structured clone.
  it("goes again when a collaborator's change narrows text to one byte a character", async () => {
    const ascii = "x".repeat(1000);
    remoteOperation(41, [{ id: "qe", html: "<p>draft</p>", version: 1 }, { id: "qeur", html: `<p>${ascii} €</p>`, version: 1 }], [], [...pageIds(), "qe", "qeur"]);
    await refuseSave("qe", 41);
    saveCalls().mockImplementationOnce(appliedReply(43));
    remoteOperation(42, [{ id: "qeur", html: `<p>${ascii} EUR</p>`, version: 2 }], [], pageIds());
    await savedAgain("qe");
  });

  // One past what an RPC message carries would fail on the way, every time: it isn't sent, and
  // editing carries on. One that can be sent is the server's to refuse, which knows why.
  it("isn't sent past what one message carries, and the page stays editable", async () => {
    saveCalls().mockClear();
    // 36 MB.
    const big = Array.from({ length: 4 }, () => Object.assign(document.createElement("p"), { textContent: "x".repeat(9e6) }));
    editor().append(...big);
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(syncStatus().textContent).toBe("Too large to save · remove content"));
    expect(syncStatus().title).toMatch(/28 MiB/);
    expect(saveCalls()).not.toHaveBeenCalled();
    expect(editor().contentEditable).toBe("true");
    // 27 MB: over what the document may hold, but sent.
    saveCalls().mockImplementationOnce(async () => refusedReply(44));
    big[3]!.remove();
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(saveCalls()).toHaveBeenCalledTimes(1));
    expect(saveCalls().mock.calls[0]![0].upserts).toHaveLength(3);
    await vi.waitFor(() => expect(syncStatus().title).toMatch(/24 MiB/));
    expect(editor().contentEditable).toBe("true");
    saveCalls().mockImplementationOnce(appliedReply(45));
    big[0]!.textContent = "fits now";
    for (const p of big.slice(1, 3)) p.remove();
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(syncStatus().textContent).toBe("Saved"));
    expect(saveCalls()).toHaveBeenCalledTimes(2);
    expect(saveCalls().mock.calls[1]![0].upserts).toEqual([expect.objectContaining({ html: expect.stringContaining(">fits now<") })]);
  }, 20_000);
});

describe("more edits", () => {
  // The table flashes the cells a paste filled.
  beforeAll(() => {
    Element.prototype.animate ??= () => ({ finished: Promise.resolve(), cancel() {} }) as unknown as Animation;
    Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  });
  let revision = 50;
  const ids = () => Array.from(editor().children, (n) => n.getAttribute("data-block-id")!);
  const send = (upserts: { id: string; html: string; version: number }[], deletedIds: string[] = []) =>
    subscriber.operation({ type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0, upserts, deletedIds, order: [...ids().filter((id) => !deletedIds.includes(id)), ...upserts.map((b) => b.id).filter((id) => !ids().includes(id))] });
  const drop = (...dropIds: string[]) => {
    for (const id of dropIds) editor().querySelector(`[data-block-id="${id}"]`)?.remove();
    send([], dropIds);
  };
  const caretIn = (node: Node, offset: number) => {
    if (editor().tabIndex < 0) editor().tabIndex = 0;
    editor().focus();
    const range = document.createRange();
    range.setStart(node, offset);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  };
  const applyOperation = () => vi.mocked((globalThis as unknown as { gadget: GadgetStub }).gadget.applyOperation);

  // Pasting a Markdown table into a cell fills the cells from there.
  it("pastes a Markdown table into a table's cells", () => {
    send([{ id: "g1", html: "<table><tbody><tr><td>a</td><td>b</td></tr></tbody></table>", version: 1 }]);
    const block = editor().querySelector('[data-block-id="g1"]')!;
    caretIn(block.querySelector("td")!.firstChild!, 0);
    const text = "| A | B |\n| --- | --- |\n| X | Y |";
    const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
      clipboardData: { items: [], files: [], getData: (type: string) => (type === "text/plain" ? text : "") },
    });
    editor().dispatchEvent(event);
    const table = editor().querySelector('[data-block-id="g1"]')!;
    expect(Array.from(table.querySelectorAll("tr"), (tr) => Array.from(tr.cells, (c) => c.textContent))).toEqual([["A", "B"], ["X", "Y"]]);
  });

  it("batches row creation when pasting a large Markdown table into an existing table cell", () => {
    send([{ id: "g1b", html: "<table><tbody><tr><td>a</td><td>b</td></tr></tbody></table>", version: 1 }]);
    const block = editor().querySelector('[data-block-id="g1b"]')!;
    caretIn(block.querySelector("td")!.firstChild!, 0);
    const bodyRows = Array.from({ length: 500 }, (_, i) => `| r${i} | v${i} |`).join("\n");
    const text = `| H1 | H2 |\n| --- | --- |\n${bodyRows}`;
    const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
      clipboardData: { items: [], files: [], getData: (type: string) => (type === "text/plain" ? text : "") },
    });
    editor().dispatchEvent(event);
    const trs = editor().querySelectorAll<HTMLTableRowElement>('[data-block-id="g1b"] tr');
    expect(trs).toHaveLength(501);
    expect(Array.from(trs[0]!.cells, (c) => c.textContent)).toEqual(["H1", "H2"]);
    expect(Array.from(trs[500]!.cells, (c) => c.textContent)).toEqual(["r499", "v499"]);
    drop("g1b");
  });

  it("keeps pasted rows in DOM table order across multiple tbody sections", () => {
    send([{ id: "g1c", html: "<table><tbody><tr><td>a</td></tr></tbody><tbody><tr><td>b</td></tr></tbody></table>", version: 1 }]);
    const block = editor().querySelector('[data-block-id="g1c"]')!;
    caretIn(block.querySelector("td")!.firstChild!, 0);
    const pasteHtml = (html: string) => editor().dispatchEvent(Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
      clipboardData: { items: [], files: [], getData: (type: string) => (type === "text/html" ? html : "") },
    }));
    pasteHtml("<table><tr><td>X</td></tr><tr><td>Y</td></tr><tr><td>Z</td></tr></table>");
    let trs = editor().querySelectorAll<HTMLTableRowElement>('[data-block-id="g1c"] tr');
    expect(Array.from(trs, (tr) => Array.from(tr.cells, (c) => c.textContent))).toEqual([["X"], ["Y"], ["Z"]]);
    // Starting growth inside a later <tbody> keeps that row at r0 (preserving its sibling cells) and appends after it.
    send([{ id: "g1d", html: "<table><tbody><tr><td>a1</td><td>a2</td></tr></tbody><tbody><tr><td>b1</td><td>b2</td></tr></tbody></table>", version: 1 }]);
    const secondRowFirstCell = editor().querySelectorAll<HTMLTableRowElement>('[data-block-id="g1d"] tr')[1]!.cells[0]!;
    caretIn(secondRowFirstCell.firstChild!, 0);
    pasteHtml("<table><tr><td>X</td></tr><tr><td>Y</td></tr></table>");
    trs = editor().querySelectorAll<HTMLTableRowElement>('[data-block-id="g1d"] tr');
    expect(Array.from(trs, (tr) => Array.from(tr.cells, (c) => c.textContent))).toEqual([["a1", "a2"], ["X", "b2"], ["Y", ""]]);
  });

  it("grows columns sideways across a tall table using a single row snapshot and preserves colgroup widths", () => {
    const rows = Array.from({ length: 500 }, (_, i) => `<tr><td>r${i}</td></tr>`).join("");
    send([{ id: "g1e", html: `<table><colgroup><col style="width: 100%;"></colgroup><thead><tr><th>H</th></tr></thead><tbody>${rows}</tbody></table>`, version: 1 }]);
    const firstTh = editor().querySelector<HTMLTableCellElement>('[data-block-id="g1e"] th')!;
    caretIn(firstTh.firstChild!, 0);
    editor().dispatchEvent(Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
      clipboardData: { items: [], files: [], getData: (type: string) => (type === "text/plain" ? "A\tB\tC" : "") },
    }));
    const trs = editor().querySelectorAll<HTMLTableRowElement>('[data-block-id="g1e"] tr');
    expect(trs).toHaveLength(501);
    expect(Array.from(trs[0]!.cells, (c) => [c.tagName, c.textContent])).toEqual([["TH", "A"], ["TH", "B"], ["TH", "C"]]);
    expect(Array.from(trs[500]!.cells, (c) => [c.tagName, c.textContent])).toEqual([["TD", "r499"], ["TD", ""], ["TD", ""]]);
    const cols = editor().querySelectorAll<HTMLTableColElement>('[data-block-id="g1e"] col');
    expect(Array.from(cols, (c) => c.style.width)).toEqual(["33.3%", "33.3%", "33.3%"]);
    drop("g1e");
  });

  it("sizes and inserts a table from the keyboard", () => {
    send([{ id: "k9", html: "<p>Here</p>", version: 1 }]);
    caretIn(editor().querySelector('[data-block-id="k9"]')!.firstChild!, 4);
    const before = editor().querySelectorAll("table").length;
    document.querySelector<HTMLButtonElement>('button[aria-label="Table"]')!.click();
    const grid = document.activeElement as HTMLElement;
    expect(grid.getAttribute("aria-label")).toMatch(/table size/i);
    for (const key of ["ArrowRight", "ArrowDown", "ArrowDown", "Enter"]) grid.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    const tables = editor().querySelectorAll("table");
    expect(tables).toHaveLength(before + 1);
    // Inserted after the paragraph, the last block.
    const table = tables[tables.length - 1]!;
    expect([table.rows.length, table.rows[0]!.cells.length]).toEqual([5, 4]);
  });

  // A collaborator's change replaced the paragraph while the link card was open: the address is
  // not inserted where the selection collapsed to.
  it("links nothing when the selected text was replaced while the link card was open", () => {
    send([{ id: "lk", html: "<p>First two old</p>", version: 1 }]);
    const text = editor().querySelector('[data-block-id="lk"]')!.firstChild!;
    caretIn(text, 6);
    getSelection()!.getRangeAt(0).setEnd(text, 9);
    document.querySelector<HTMLButtonElement>('button[aria-label="Link"]')!.click();
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Link address"]')!;
    send([{ id: "lk", html: "<p>First two NEW</p>", version: 2 }]);
    input.value = "https://example.com/";
    const execCommand = vi.fn(() => true);
    Object.assign(document, { execCommand });
    try { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); } finally { delete (document as { execCommand?: unknown }).execCommand; }
    expect(execCommand).not.toHaveBeenCalled();
    expect(editor().querySelector('[data-block-id="lk"]')!.innerHTML).toBe("First two NEW");
  });

  // A change that fails to save drops out of what the page shows, whatever else is pending:
  // otherwise this page alone would show it, until its next reconnect. Of the saved settings,
  // the newest wins, whether a reply or a collaborator's broadcast arrives first.
  it("shows the newest saved settings with only the pending changes on top", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // The mock gadget beforeAll installed.
    const { gadget } = globalThis as unknown as { gadget: GadgetStub };
    const replies: PromiseWithResolvers<DocSettings>[] = [];
    Object.assign(gadget, { setSettings: vi.fn(() => { const reply = Promise.withResolvers<DocSettings>(); replies.push(reply); return reply.promise; }) });
    const menu = document.querySelector<HTMLButtonElement>('button[aria-label="Typeface & width"]')!;
    const page = document.querySelector<HTMLElement>(".page")!;
    const pick = (label: string) => document.querySelector<HTMLElement>(`[role="menuitemradio"][aria-label="${label}"]`)!.click();
    const shown = () => [page.dataset.font, page.classList.contains("wide")];
    try {
      menu.click();
      pick("Serif");
      pick("Mono");
      expect(shown()).toEqual(["mono", false]);
      replies[0]!.reject(new Error("offline"));
      replies[1]!.reject(new Error("offline"));
      await vi.waitFor(() => expect(shown()).toEqual(["sans", false]));
      // A failed typeface, then a width change that saves.
      pick("Serif");
      document.querySelector<HTMLElement>('[role="menuitemcheckbox"]')!.click();
      expect(shown()).toEqual(["serif", true]);
      replies[2]!.reject(new Error("offline"));
      replies[3]!.resolve({ font: "sans", wide: true });
      await vi.waitFor(() => expect(shown()).toEqual(["sans", true]));
      // A collaborator's newer change arrives before the reply to this page's older one.
      pick("Serif");
      subscriber.operation({ type: "settings", senderId: "someone", settings: { font: "mono", wide: true, revision: 11 } });
      replies[4]!.resolve({ font: "serif", wide: true, revision: 10 });
      await new Promise((resolve) => setTimeout(resolve));
      expect(shown()).toEqual(["mono", true]);
    } finally {
      menu.click();
      error.mockRestore();
      // Back to the settings the other tests start from.
      subscriber.operation({ type: "settings", senderId: "someone", settings: { font: "sans", wide: false, revision: 12 } });
    }
  });

  // A code block's lines are <br>s; copied as plain text, they stay lines.
  it("copies a code block's lines as plain text", () => {
    send([{ id: "cb", html: "<pre>const a = 1;<br>const b = 2;</pre>", version: 1 }]);
    caretIn(editor().querySelector('[data-block-id="cb"]')!.firstChild!, 0);
    editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    const data = new Map<string, string>();
    const copy = Object.assign(new Event("copy", { bubbles: true, cancelable: true }), { clipboardData: { setData: (type: string, value: string) => data.set(type, value) } });
    (document.activeElement ?? document).dispatchEvent(copy);
    expect(data.get("text/plain")).toBe("```\nconst a = 1;\nconst b = 2;\n```");
  });

  it("copies a table as a Markdown table, escaping pipes and the backslashes before them", () => {
    send([{ id: "tp", html: String.raw`<table><tbody><tr><td>a|b</td><td>c\|d</td><td>e\\|f</td><td>C:\dir\</td></tr></tbody></table>`, version: 1 }]);
    caretIn(editor().querySelector('[data-block-id="tp"] td')!.firstChild!, 0);
    editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    const data = new Map<string, string>();
    const copy = Object.assign(new Event("copy", { bubbles: true, cancelable: true }), { clipboardData: { setData: (type: string, value: string) => data.set(type, value) } });
    (document.activeElement ?? document).dispatchEvent(copy);
    expect(data.get("text/plain")!.split("\n")[0]).toBe(String.raw`| a\|b | c\\\|d | e\\\\\|f | C:\dir\ |`);
  });

  it("copies a skewed or wide ragged table without unbounded column padding", () => {
    const wide = "w".repeat(1_000);
    send([{ id: "skew", html: `<table><tbody><tr><th>${wide}</th></tr>${"<tr><td>x</td></tr>".repeat(100)}</tbody></table>`, version: 1 }]);
    caretIn(editor().querySelector('[data-block-id="skew"] th')!.firstChild!, 0);
    editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    const data = new Map<string, string>();
    const copy = Object.assign(new Event("copy", { bubbles: true, cancelable: true }), { clipboardData: { setData: (type: string, value: string) => data.set(type, value) } });
    (document.activeElement ?? document).dispatchEvent(copy);
    const lines = data.get("text/plain")!.split("\n");
    expect(lines[0]).toBe(`| ${wide} |`);
    // Short rows pad to the 40-char column cap rather than the 1,000-char cell.
    expect(lines[1]).toBe(`| ${"-".repeat(40)} |`);
    expect(lines[2]).toBe(`| ${"x".padEnd(40)} |`);

    // When even 40-char-capped padding would exceed MAX_DOCUMENT_BYTES, fall back to unpadded body
    // rows while still widening the header and delimiter to `cols` so GFM keeps wider body rows.
    const c40 = `<td>${"a".repeat(40)}</td>`;
    const ragged = `<table><tbody><tr><th>h</th></tr><tr>${c40.repeat(2_000)}</tr>${"<tr><td>x</td></tr>".repeat(294)}</tbody></table>`;
    send([{ id: "rag", html: ragged, version: 1 }]);
    caretIn(editor().querySelector('[data-block-id="rag"] th')!.firstChild!, 0);
    editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    data.clear();
    (document.activeElement ?? document).dispatchEvent(copy);
    const ragLines = data.get("text/plain")!.split("\n");
    expect(ragLines.length).toBe(297);
    expect(ragLines[0]!.split("|").length - 2).toBe(2_000);
    expect(ragLines[1]).toBe("|" + " --- |".repeat(2_000));
    expect(ragLines[3]).toBe("| x |");
    drop("skew", "rag");
  }, 20_000);

  // Only the selected text goes: the start of the first cell and the end of the last stay.
  it("deletes a selection across cells without the text around it", () => {
    send([{ id: "x2", html: "<table><tbody><tr><td>First cell</td><td>Middle</td><td>Second cell</td></tr></tbody></table>", version: 1 }]);
    const cells = editor().querySelectorAll('[data-block-id="x2"] td');
    caretIn(cells[0]!.firstChild!, 6);
    getSelection()!.getRangeAt(0).setEnd(cells[2]!.firstChild!, 6);
    editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
    expect(Array.from(editor().querySelectorAll('[data-block-id="x2"] td'), (c) => c.innerHTML)).toEqual(["First ", "<br>", " cell"]);
  });

  // Text dropped in a code block is code, not Markdown: "# comment" stays a comment.
  it("drops text into a code block as it is", () => {
    send([{ id: "c7", html: "<pre>x = 1</pre>", version: 1 }]);
    const at = document.createRange();
    at.setStart(editor().querySelector('[data-block-id="c7"]')!.firstChild!, 5);
    const execCommand = vi.fn(() => true);
    Object.assign(document, { caretRangeFromPoint: () => at, execCommand });
    const event = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
      clientX: 0, clientY: 0,
      dataTransfer: { items: [], files: [], getData: (type: string) => (type === "text/plain" ? "\n# comment\nprint(1)" : "") },
    });
    try { editor().dispatchEvent(event); } finally { delete (document as { caretRangeFromPoint?: unknown }).caretRangeFromPoint; delete (document as { execCommand?: unknown }).execCommand; }
    expect(execCommand).toHaveBeenCalledWith("insertHTML", false, "\n# comment\nprint(1)");
  });

  // A grid dropped on a table cell fills the cells from there, as pasting it does.
  it("fills a table's cells with a grid dropped on one", () => {
    send([{ id: "g2", html: "<table><tbody><tr><td>A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr></tbody></table>", version: 1 }]);
    const at = document.createRange();
    at.setStart(editor().querySelector('[data-block-id="g2"] td')!.firstChild!, 0);
    Object.assign(document, { caretRangeFromPoint: () => at });
    const event = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
      clientX: 0, clientY: 0,
      dataTransfer: { items: [], files: [], getData: (type: string) => (type === "text/plain" ? "X\tY\nZ\tW" : "") },
    });
    try { editor().dispatchEvent(event); } finally { delete (document as { caretRangeFromPoint?: unknown }).caretRangeFromPoint; }
    const table = editor().querySelector('[data-block-id="g2"]')!;
    expect(table.querySelectorAll("table table")).toHaveLength(0);
    expect(Array.from(table.querySelectorAll("tr"), (tr) => Array.from(tr.cells, (c) => c.textContent))).toEqual([["X", "Y"], ["Z", "W"]]);
  });

  // Text dragged within the document is the browser's to move: claiming its dragover or drop
  // would stop the move. Text dragged in from elsewhere is still inserted here.
  it("leaves text dragged within the document to the browser", () => {
    send([{ id: "dg", html: "<p>First word</p>", version: 1 }]);
    const drag = (type: string) => {
      const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer: { types: ["text/plain"], items: [], files: [], getData: () => "" } });
      editor().querySelector('[data-block-id="dg"]')!.firstChild!.dispatchEvent(event);
      return event.defaultPrevented;
    };
    drag("dragstart");
    expect([drag("dragover"), drag("drop")]).toEqual([false, false]);
    drag("dragend");
    expect(drag("dragover")).toBe(true);
  });

  // A block deleted remotely while it was typed in, then re-created by this page's save: the next
  // remote change merges against that save, not the text from before the deletion.
  it("merges against a re-created block's save, not the deleted version", async () => {
    send([{ id: "d1", html: "<p>foo</p>", version: 1 }]);
    const block = editor().querySelector('[data-block-id="d1"]')!;
    caretIn(block.firstChild!, 3);
    send([], ["d1"]);
    expect(editor().querySelector('[data-block-id="d1"]')).toBe(block);
    (block.firstChild as Text).appendData(" A");
    applyOperation().mockImplementationOnce(async (op) => ({
      status: "applied", revision: ++revision, conflicts: [], order: op.order,
      upserts: (op.upserts ?? []).map((b) => ({ id: b.id, html: b.html, version: b.baseVersion + 1 })),
    }));
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(applyOperation()).toHaveBeenCalled());
    await vi.waitFor(() => expect(applyOperation().mock.results.at(-1)?.type).toBe("return"));
    await Promise.resolve();
    getSelection()!.removeAllRanges();
    editor().blur();
    send([{ id: "d1", html: "<p>bar A</p>", version: 2 }]);
    await vi.waitFor(() => expect(editor().querySelector('[data-block-id="d1"]')?.textContent).toBe("bar A"));
  });

  // Another editor re-creates a block while this page's deletion of it is in flight: once the
  // deletion's reply comes, the re-created block shows. The server applied the deletion first.
  it("shows a block re-created while this page's deletion of it was saving", async () => {
    send([{ id: "r1", html: "<p>one</p>", version: 1 }, { id: "r2", html: "<p>keep</p>", version: 1 }]);
    send([{ id: "r1", html: "<p>one more</p>", version: 3 }]);
    const deletedAt = ++revision;
    let reply!: () => void;
    applyOperation().mockImplementationOnce((op) => new Promise((resolve) => {
      reply = () => resolve({ status: "applied", revision: deletedAt, conflicts: [], order: op.order, deletedIds: (op.deletes ?? []).map((d) => d.id) });
    }));
    editor().querySelector('[data-block-id="r1"]')!.remove();
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(reply).toBeDefined());
    send([{ id: "r1", html: "<p>again</p>", version: 1 }]);
    reply();
    await vi.waitFor(() => expect(applyOperation().mock.results.at(-1)?.type).toBe("return"));
    await vi.waitFor(() => expect(editor().querySelector('[data-block-id="r1"]')?.textContent).toBe("again"));
  });

  // A deletion that arrives while a save is in flight is newer than that save's conflict reply:
  // the stale version the reply carries must not bring the block back.
  it("keeps a block deleted after the version a conflict reply brings", async () => {
    send([{ id: "k1", html: "<p>foo</p>", version: 1 }]);
    editor().querySelector('[data-block-id="k1"]')!.textContent = "foo x";
    let reply!: () => void;
    applyOperation().mockImplementationOnce((op) => new Promise((resolve) => {
      reply = () => resolve({ status: "applied", revision: ++revision, conflicts: [{ id: "k1", html: "<p>bar foo</p>", version: 2 }], order: op.order });
    }));
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(reply).toBeDefined());
    editor().querySelector('[data-block-id="k1"]')!.remove();
    send([], ["k1"]);
    reply();
    await vi.waitFor(() => expect(applyOperation().mock.results.at(-1)?.type).toBe("return"));
    await new Promise((r) => setTimeout(r, 20));
    expect(editor().querySelector('[data-block-id="k1"]')).toBeNull();
  });
});

describe("sync through deletions and moves", () => {
  let revision = 100;
  const ids = () => Array.from(editor().children, (n) => n.getAttribute("data-block-id")!);
  const block = (id: string) => editor().querySelector<HTMLElement>(`[data-block-id="${id}"]`)!;
  const send = (upserts: StoredBlock[], order = [...ids(), ...upserts.map((b) => b.id).filter((id) => !ids().includes(id))]) =>
    subscriber.operation({ type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0, upserts, deletedIds: [], order });
  // The server: what `scene` answers, and everything else applied as sent.
  const serve = (scene: (op: Operation) => Promise<ApplyOperationResult | undefined>) =>
    vi.mocked((globalThis as unknown as { gadget: GadgetStub }).gadget.applyOperation).mockImplementation(async (op) => (await scene(op)) ?? {
      status: "applied", revision: ++revision, conflicts: [], order: op.order,
      upserts: (op.upserts ?? []).map((b) => ({ id: b.id, html: b.html, version: b.baseVersion + 1 })),
      deletedIds: (op.deletes ?? []).map((d) => d.id),
    });

  // Someone deletes a block while this page's edit of it is saving, and another page re-creates it
  // with its own edit before this page's re-creation lands: the two edits are merged.
  it("merges a block deleted under its save with a concurrent re-creation", async () => {
    getSelection()!.removeAllRanges();
    editor().blur();
    send([{ id: "m1", html: "<p>alpha beta</p>", version: 1 }]);
    const tries: BlockUpsert[] = [];
    serve(async (op) => {
      const mine = op.upserts?.find((b) => b.id === "m1");
      if (!mine) return;
      tries.push(mine);
      if (tries.length === 1) return { status: "conflict", revision, conflicts: [{ id: "m1", html: null, version: 0, missing: true }] };
      if (tries.length === 2) return { status: "conflict", revision: ++revision, conflicts: [{ id: "m1", html: "<p>Their alpha beta</p>", version: revision }] };
    });
    block("m1").textContent = "alpha beta mine";
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(tries).toHaveLength(3));
    expect(tries[1]!.baseVersion).toBe(0);
    expect(tries[2]!.html).toContain("Their alpha beta mine");
    expect(block("m1").textContent).toBe("Their alpha beta mine");
  });

  // A collaborator's edit the server took just before this page's move arrives while the move is
  // saving, with the order from before the move: the move stays, here and in what is saved next.
  it("keeps a move when an older event arrives during its save", async () => {
    send(["o1", "o2", "o3"].map((id) => ({ id, html: `<p>${id}</p>`, version: 1 })));
    const before = ids();
    const reply = Promise.withResolvers<void>();
    let moved: string[] | undefined;
    const later: string[][] = [];
    serve(async (op) => {
      const order = op.order ?? [];
      if (moved) { later.push(order); return; }
      if (order.indexOf("o3") > order.indexOf("o1")) return;
      moved = order;
      await reply.promise;
      return { status: "applied", revision: ++revision, conflicts: [], upserts: [], deletedIds: [], order };
    });
    block("o1").before(block("o3"));
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(moved).toBeDefined());
    send([{ id: "o1", html: "<p>o1 typed</p>", version: 2 }], before);
    reply.resolve();
    await new Promise((r) => setTimeout(r, 20));
    window.dispatchEvent(new Event("pagehide"));
    await new Promise((r) => setTimeout(r, 20));
    expect(block("o1").textContent).toBe("o1 typed");
    expect(ids().indexOf("o3")).toBeLessThan(ids().indexOf("o1"));
    for (const order of later) expect(order.indexOf("o3")).toBeLessThan(order.indexOf("o1"));
  });

  // A collaborator's edit arrives before this page's move is saved (during the save debounce),
  // with the order from before the move: the move stays, and is what is saved next.
  it("keeps a move not yet saved when an event arrives with the older order", async () => {
    send(["u1", "u2", "u3"].map((id) => ({ id, html: `<p>${id}</p>`, version: 1 })));
    const before = ids();
    const saved: string[][] = [];
    serve(async (op) => { saved.push(op.order ?? []); return undefined; });
    block("u1").before(block("u3"));
    send([{ id: "u1", html: "<p>u1 typed</p>", version: 2 }], before);
    expect(block("u1").textContent).toBe("u1 typed");
    expect(ids().indexOf("u3")).toBeLessThan(ids().indexOf("u1"));
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]!.indexOf("u3")).toBeLessThan(saved[0]!.indexOf("u1"));
  });

  // A collaborator inserts a block while this page's move is saving, and the page moves again
  // before the reply: the new block stays where the collaborator put it in what is saved next.
  it("keeps a block inserted during a move's save in place through a second move", async () => {
    send(["q1", "q2", "q3", "q4"].map((id) => ({ id, html: `<p>${id}</p>`, version: 1 })));
    const withNew = (order: string[]) => order.flatMap((id) => (id === "q1" ? ["q1", "qn"] : [id]));
    const before = ids();
    const reply = Promise.withResolvers<void>();
    let moved: string[] | undefined;
    const later: string[][] = [];
    serve(async (op) => {
      const order = op.order ?? [];
      if (moved) { later.push(order); return; }
      moved = order;
      await reply.promise;
      return { status: "applied", revision: ++revision, conflicts: [], upserts: [], deletedIds: [], order: withNew(order) };
    });
    block("q3").before(block("q4"));
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(moved).toBeDefined());
    send([{ id: "qn", html: "<p>new</p>", version: 1 }], withNew(before));
    block("q1").before(block("q2"));
    reply.resolve();
    await vi.waitFor(() => expect(later).toHaveLength(1));
    const saved = later[0]!;
    expect(saved.indexOf("qn")).toBe(saved.indexOf("q1") + 1);
    expect(saved.indexOf("q2")).toBeLessThan(saved.indexOf("q1"));
    expect(saved.indexOf("q4")).toBeLessThan(saved.indexOf("q3"));
  });

  // A block that came in during a move's save, which the move doesn't hold, then moved by its
  // writer while an IME composes in it: the others go around it, since moved, the browser would
  // drop the composition. A block not saved yet keeps its place among them.
  it("keeps a block being composed in where it is while a move's save is in flight", async () => {
    send(["k1", "k2", "k3", "k4"].map((id) => ({ id, html: `<p>${id}</p>`, version: 1 })));
    const reply = Promise.withResolvers<void>();
    let sent = false;
    serve(async (op) => {
      if (sent) return;
      sent = true;
      await reply.promise;
      return { status: "applied", revision: ++revision, conflicts: [], upserts: [], deletedIds: [], order: op.order };
    });
    block("k3").before(block("k4"));
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(sent).toBe(true));
    block("k1").before(block("k2"));
    const others = ids().filter((id) => !id.startsWith("k"));
    send([{ id: "kn", html: "<p>new</p>", version: 1 }], [...others, "k1", "kn", "k2", "k3", "k4"]);
    expect(ids().slice(-5)).toEqual(["k2", "k1", "kn", "k4", "k3"]);
    if (editor().tabIndex < 0) editor().tabIndex = 0;
    editor().focus();
    getSelection()!.collapse(block("kn").firstChild!, 1);
    const composed = block("kn");
    const unsaved = Object.assign(document.createElement("p"), { textContent: "mine" });
    unsaved.dataset.blockId = "ku";
    block("k4").before(unsaved);
    const removed = new MutationObserver(() => {});
    removed.observe(editor(), { childList: true });
    editor().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    try {
      send([], [...others, "k1", "k2", "k3", "kn", "k4"]);
      expect(ids().slice(-6)).toEqual(["k2", "k1", "ku", "k4", "k3", "kn"]);
      expect(removed.takeRecords().flatMap((r) => [...r.removedNodes])).not.toContain(composed);
    } finally {
      removed.disconnect();
      editor().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      editor().blur();
      unsaved.remove();
      reply.resolve();
    }
  });

  // A collaborator's change that fails to go into a block with an unsaved edit leaves the edit on
  // the version it was made on: saved, it conflicts and is merged, rather than overwriting the
  // change. A new block of the same event is on the page all the same.
  it("keeps an edit on its version when a collaborator's change fails to merge into it", async () => {
    getSelection()!.removeAllRanges();
    editor().blur();
    send([{ id: "mf1", html: "<p>alpha beta</p>", version: 1 }]);
    block("mf1").textContent = "alpha beta mine";
    const theirs = { id: "mf1", html: "<p>Their alpha beta</p>", version: 2 };
    const fault = vi.spyOn(Element.prototype, "replaceWith").mockImplementationOnce(() => { throw new Error("merge failed"); });
    try {
      expect(() => send([{ id: "mfn", html: "<p>new</p>", version: 1 }, theirs])).toThrow("merge failed");
    } finally { fault.mockRestore(); }
    expect(block("mfn").textContent).toBe("new");
    expect(block("mf1").textContent).toBe("alpha beta mine");
    const tries: BlockUpsert[] = [];
    serve(async (op) => {
      const mine = op.upserts?.find((b) => b.id === "mf1");
      if (!mine) return;
      tries.push(mine);
      if (tries.length === 1) return { status: "conflict", revision, conflicts: [theirs] };
    });
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(tries).toHaveLength(2));
    expect(tries.map((b) => [b.baseVersion, plainText(b.html)])).toEqual([[1, "alpha beta mine"], [2, "Their alpha beta mine"]]);
  });

  // The same for one held back through an IME composition: held until it goes in.
  it("holds a change back through a composition until it goes in", async () => {
    send([{ id: "mf2", html: "<p>gamma</p>", version: 1 }]);
    if (editor().tabIndex < 0) editor().tabIndex = 0;
    editor().focus();
    block("mf2").textContent = "gamma mine";
    getSelection()!.collapse(block("mf2").firstChild!, 3);
    const tries: BlockUpsert[] = [];
    serve(async (op) => {
      const mine = op.upserts?.find((b) => b.id === "mf2");
      if (mine) tries.push(mine);
      return undefined;
    });
    editor().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    send([{ id: "mf2", html: "<p>Their gamma</p>", version: 2 }]);
    expect(block("mf2").textContent).toBe("gamma mine");
    // Its first try at going in, once the composition ends, fails.
    const failed = vi.fn((e: ErrorEvent) => e.preventDefault());
    window.addEventListener("error", failed);
    const fault = vi.spyOn(Element.prototype, "replaceWith").mockImplementationOnce(() => { throw new Error("merge failed"); });
    try {
      editor().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      await vi.waitFor(() => expect(fault).toHaveBeenCalled());
    } finally {
      fault.mockRestore();
      window.removeEventListener("error", failed);
    }
    expect(failed).toHaveBeenCalled();
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(tries).toHaveLength(1));
    expect([tries[0]!.baseVersion, plainText(tries[0]!.html)]).toEqual([2, "Their gamma mine"]);
    expect(block("mf2").textContent).toBe("Their gamma mine");
    editor().blur();
  });

  // Deleted, then re-created by someone else while composed in, then gone from a newer snapshot:
  // the re-creation, held back, is gone with it, and the draft is saved as a block of its own.
  it("drops a re-creation held back through a composition that a snapshot no longer has", async () => {
    send([{ id: "mf3", html: "<p>delta</p>", version: 1 }]);
    if (editor().tabIndex < 0) editor().tabIndex = 0;
    editor().focus();
    block("mf3").textContent = "delta mine";
    getSelection()!.collapse(block("mf3").firstChild!, 3);
    const tries: BlockUpsert[] = [];
    serve(async (op) => {
      const mine = op.upserts?.find((b) => b.id === "mf3");
      if (mine) tries.push(mine);
      return undefined;
    });
    editor().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    try {
      subscriber.operation({ type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0, upserts: [], deletedIds: ["mf3"], order: ids().filter((id) => id !== "mf3") });
      send([{ id: "mf3", html: "<p>recreated</p>", version: 9 }]);
      // The server's other blocks as this page has them, at no newer version.
      const blocks = ids().filter((id) => id !== "mf3").map((id) => ({ id, html: "", version: 0 }));
      subscriber.operation({ type: "snapshot", senderId: "someone", document: { revision: ++revision, title: "Doc", lastModified: 0, blocks } });
    } finally {
      editor().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    }
    editor().blur();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(block("mf3").textContent).toBe("delta mine");
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(tries).toHaveLength(1));
    expect([tries[0]!.baseVersion, plainText(tries[0]!.html)]).toEqual([0, "delta mine"]);
  });

  // This page's edit of a block a collaborator deleted: the save is told the block is missing, at
  // the deletion's revision, and the next re-creates it -- waiting on `held`, if given.
  const recreate = async (id: string, held?: Promise<void>) => {
    getSelection()!.removeAllRanges();
    editor().blur();
    send([{ id, html: "<p>eps</p>", version: 1 }]);
    block(id).textContent = "eps mine";
    const tries: Operation[] = [];
    let deletedAt = 0;
    serve(async (op) => {
      if (!op.upserts?.some((b) => b.id === id)) return;
      tries.push(op);
      if (tries.length === 1) return { status: "conflict", revision: deletedAt = ++revision, conflicts: [{ id, html: null, version: 0, missing: true }] };
      await held;
    });
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(tries).toHaveLength(2));
    const upsert = tries[1]!.upserts!.find((b) => b.id === id)!;
    expect(upsert.baseVersion).toBe(0);
    return { deletedAt, sender: tries[1]!.senderId!, html: upsert.html };
  };
  const deletion = (id: string, rev: number) =>
    subscriber.operation({ type: "operation", senderId: "someone", revision: rev, title: "Doc", lastModified: 0, upserts: [], deletedIds: [id], order: ids().filter((other) => other !== id) });
  // Kept, as the server has it: the next edit is saved on top of the re-creation.
  const expectKept = async (id: string) => {
    expect(block(id).textContent).toBe("eps mine");
    const saved: Operation[] = [];
    serve(async (op) => { saved.push(op); return undefined; });
    block(id).textContent = "eps mine again";
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(saved.length).toBeGreaterThan(0));
    expect(saved[0]!.upserts!.find((b) => b.id === id)?.baseVersion).toBe(1);
    expect(saved[0]!.deletes ?? []).toEqual([]);
  };

  it("keeps a block it re-created when the older deletion's broadcast comes after the save's reply", async () => {
    const { deletedAt, sender, html } = await recreate("mf4");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const recreatedAt = revision;
    deletion("mf4", deletedAt);
    subscriber.operation({ type: "operation", senderId: sender, revision: recreatedAt, title: "Doc", lastModified: 0, upserts: [{ id: "mf4", html, version: 1 }], deletedIds: [], order: ids() });
    await expectKept("mf4");
  });

  it("keeps a block it re-created when the older deletion's broadcast comes while the save is in flight", async () => {
    const reply = Promise.withResolvers<void>();
    const { deletedAt } = await recreate("mf5", reply.promise);
    deletion("mf5", deletedAt);
    expect(block("mf5").textContent).toBe("eps mine");
    reply.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expectKept("mf5");
  });

  // A block this page deletes, the deletion saved at a revision two past a collaborator's edit of
  // the block and one past their deletion, which reach the page after -- the save waiting on
  // `held`, if given. Returns the edit's revision.
  const deleteHere = async (id: string, held?: Promise<void>) => {
    getSelection()!.removeAllRanges();
    editor().blur();
    send([{ id, html: "<p>zeta</p>", version: 1 }]);
    const editedAt = revision + 1, deletedAt = revision + 3;
    revision = deletedAt;
    const sent: Operation[] = [];
    serve(async (op) => {
      if (!op.deletes?.some((d) => d.id === id)) return;
      sent.push(op);
      await held;
      return { status: "applied", revision: deletedAt, conflicts: [], upserts: [], deletedIds: [id], order: op.order };
    });
    block(id).remove();
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    return editedAt;
  };
  const edited = (id: string, rev: number) =>
    subscriber.operation({ type: "operation", senderId: "someone", revision: rev, title: "Doc", lastModified: 0, upserts: [{ id, html: "<p>zeta theirs</p>", version: 2 }], deletedIds: [], order: [...ids(), id] });

  it("keeps a block it deleted gone when a collaborator's older edit and deletion of it come after", async () => {
    const editedAt = await deleteHere("mf6");
    await new Promise((resolve) => setTimeout(resolve, 0));
    edited("mf6", editedAt);
    deletion("mf6", editedAt + 1);
    expect(editor().querySelector('[data-block-id="mf6"]')).toBeNull();
  });

  it("drops a collaborator's older edit of a block, held while its deletion here was saving", async () => {
    const reply = Promise.withResolvers<void>();
    const editedAt = await deleteHere("mf7", reply.promise);
    edited("mf7", editedAt);
    reply.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(editor().querySelector('[data-block-id="mf7"]')).toBeNull();
  });
});

describe("editor keys, menus and undo", () => {
  beforeAll(() => {
    Element.prototype.animate ??= () => ({ finished: Promise.resolve(), cancel() {} }) as unknown as Animation;
    Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  });
  let revision = 200;
  const ids = () => Array.from(editor().children, (n) => n.getAttribute("data-block-id")!);
  const show = (id: string, html: string) => {
    subscriber.operation({ type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0, upserts: [{ id, html, version: 1 }], deletedIds: [], order: [...ids().filter((x) => x !== id), id] });
    return editor().querySelector<HTMLElement>(`[data-block-id="${id}"]`)!;
  };
  const caretIn = (node: Node, start: number, endNode = node, end = start) => {
    if (editor().tabIndex < 0) editor().tabIndex = 0;
    editor().focus();
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(endNode, end);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  };
  const key = (init: KeyboardEventInit, target: EventTarget = editor()) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  const undo = () => key({ key: "z", ctrlKey: true, metaKey: true });
  const redo = () => key({ key: "z", ctrlKey: true, metaKey: true, shiftKey: true });
  // The document as saved: without the placeholder hint on the empty line.
  const doc = () => editor().innerHTML.replace(/ data-ph="[^"]*"/g, "");
  // Runs `fn` with the browser's editing commands stubbed out; returns the stub.
  const withExec = (fn: () => void) => {
    const execCommand = vi.fn(() => true);
    Object.assign(document, { execCommand });
    try { fn(); } finally { delete (document as { execCommand?: unknown }).execCommand; }
    return execCommand;
  };
  // A row of the open menu (a closing one may still be fading out).
  const menuRow = (label: string) => Array.from(document.querySelectorAll<HTMLElement>(".pop:not(.closing) .mi")).find((r) => r.textContent!.startsWith(label))!;

  // Ctrl+Alt is AltGr off a Mac: AltGr+0 that types "@" is typing, not "Paragraph". Ctrl+Alt+2 is
  // the shortcut, also where the key types "é" unshifted (French).
  it("types AltGr characters on the digit keys, and keeps Ctrl+Alt+digit as the heading shortcut", () => {
    const block = show("ag", "<p>Mail</p>");
    caretIn(block.firstChild!, 4);
    let typed = false;
    expect(withExec(() => { typed = key({ key: "@", code: "Digit0", ctrlKey: true, altKey: true, modifierAltGraph: true }); })).not.toHaveBeenCalled();
    expect(typed).toBe(true);
    expect(withExec(() => key({ key: "2", code: "Digit2", ctrlKey: true, altKey: true }))).toHaveBeenCalledWith("formatBlock", false, "<h2>");
    expect(withExec(() => key({ key: "é", code: "Digit2", ctrlKey: true, altKey: true }))).toHaveBeenCalledWith("formatBlock", false, "<h2>");
  });

  it("undoes and redoes deleting a selected image", () => {
    const block = show("im", '<p>a<img class="doc-image" src="data:image/png;base64,AA" alt="x">b</p>');
    caretIn(block.firstChild!, 1);
    const before = doc();
    block.querySelector("img")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    key({ key: "Backspace" });
    const after = doc();
    expect(editor().querySelector('[data-block-id="im"] img')).toBeNull();
    undo();
    expect(doc()).toBe(before);
    redo();
    expect(doc()).toBe(after);
  });

  // The move's undo step holds the image's block too: undoing past the deletion must not delete it again.
  it("undoes a move after undoing an image deletion made after it", () => {
    show("mv", "<p>Top</p>");
    const block = show("mi", '<p>a<img class="doc-image" src="data:image/png;base64,AA" alt="x">b</p>');
    caretIn(block.firstChild!, 1);
    const before = doc();
    key({ key: "ArrowUp", altKey: true, shiftKey: true });
    const moved = doc();
    expect(moved).not.toBe(before);
    block.querySelector("img")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    key({ key: "Backspace" });
    undo();
    expect(doc()).toBe(moved);
    undo();
    expect(doc()).toBe(before);
  });

  it("undoes and redoes changing a link's address", () => {
    const block = show("la", '<p>See <a href="https://old.example/">the site</a> now</p>');
    caretIn(block.querySelector("a")!.firstChild!, 2);
    const before = doc();
    document.querySelector<HTMLButtonElement>('button[aria-label="Link"]')!.click();
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Link address"]')!;
    input.value = "https://new.example/";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const after = doc();
    expect(block.querySelector("a")!.getAttribute("href")).toBe("https://new.example/");
    undo();
    expect(doc()).toBe(before);
    redo();
    expect(doc()).toBe(after);
  });

  it("undoes and redoes inserting a divider", () => {
    const block = show("dv", "<p>Above</p>");
    caretIn(block.firstChild!, 5);
    const before = doc();
    document.querySelector<HTMLButtonElement>('button[aria-label="More"]')!.click();
    menuRow("Divider").click();
    const after = doc();
    expect(block.nextElementSibling?.tagName).toBe("HR");
    undo();
    expect(doc()).toBe(before);
    redo();
    expect(doc()).toBe(after);
  });

  it("undoes and redoes making a to-do list", () => {
    const block = show("td", "<p>One</p>");
    caretIn(block.firstChild!, 3);
    const before = doc();
    key({ key: "(", code: "Digit9", ctrlKey: true, metaKey: true, shiftKey: true });
    const after = doc();
    expect(editor().querySelector('[data-block-id="td"]')!.matches("ul.checklist")).toBe(true);
    undo();
    expect(doc()).toBe(before);
    redo();
    expect(doc()).toBe(after);
  });

  it("undoes and redoes taking an item out of its list", () => {
    show("lp", "<p>Before</p>");
    const list = show("ll", "<ul><li>One</li><li>Two</li><li>Three</li></ul>");
    caretIn(list.children[1]!.firstChild!, 0);
    const before = doc();
    key({ key: "Backspace" });
    const after = doc();
    expect(Array.from(editor().children).slice(-3).map((n) => n.tagName)).toEqual(["UL", "P", "UL"]);
    undo();
    expect(doc()).toBe(before);
    redo();
    expect(doc()).toBe(after);
  });

  // Indenting wraps the line in a quote: in a table that would put a quote in the cells.
  it("doesn't indent inside a table", () => {
    const table = show("ti", "<table><tbody><tr><td>A1</td><td>B1</td></tr></tbody></table>");
    const cells = table.querySelectorAll("td");
    const execCommand = withExec(() => {
      caretIn(cells[0]!.firstChild!, 1, cells[1]!.firstChild!, 1);
      key({ key: "Tab" });
      caretIn(cells[0]!.firstChild!, 1);
      document.querySelector<HTMLButtonElement>('button[aria-label="More"]')!.click();
      menuRow("Indent").click();
    });
    expect(execCommand).not.toHaveBeenCalledWith("indent", false, null);
    expect(editor().querySelector('[data-block-id="ti"] blockquote')).toBeNull();
  });

  const paste = (html: string, files: File[]) => editor().dispatchEvent(Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
    clipboardData: { items: [], files, getData: (type: string) => (type === "text/html" ? html : "") },
  }));
  const png = () => new File([new Uint8Array([137, 80, 78, 71])], "cells.png", { type: "image/png" });

  // Excel and Word put a picture of the copied cells beside their HTML: the cells are pasted.
  it("pastes copied cells, not the picture of them beside", () => {
    caretIn(show("px", "<p>Here</p>").firstChild!, 4);
    expect(withExec(() => paste("<table><tr><td>1</td><td>2</td></tr></table>", [png()])))
      .toHaveBeenCalledWith("insertHTML", false, expect.stringContaining("<table>"));
  });

  // A copied web image comes as its file beside HTML of just the <img>: the file is pasted.
  it("pastes a copied image's file over HTML holding only the image", () => {
    caretIn(show("pi", "<p>Here</p>").firstChild!, 4);
    expect(withExec(() => paste('<meta charset="utf-8"><img src="https://example.com/cat.png">', [png()])))
      .not.toHaveBeenCalledWith("insertHTML", false, expect.anything());
    expect(document.querySelector(".status")!.textContent).toContain("Adding image");
  });

  // The document's own Markdown, pasted back as text, keeps its pictures: through the same
  // rebuild as a pasted <img>, never as their data URL in the text.
  it("pastes an embedded image in Markdown text as the image", () => {
    caretIn(show("mdi", "<p>Here</p>").firstChild!, 4);
    const src = "data:image/png;base64,iVBORw0KGgo=";
    const execCommand = withExec(() => editor().dispatchEvent(Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
      clipboardData: { items: [], files: [], getData: (type: string) => (type === "text/plain" ? `# Notes\n\n![Shot](${src})` : "") },
    })));
    expect(execCommand).toHaveBeenCalledWith("insertHTML", false, `<h1>Notes</h1><p><img class="doc-image" draggable="true" src="${src}" alt="Shot" style="height: auto;"></p>`);
  });

  it("picks a colour from the keyboard", () => {
    caretIn(show("co", "<p>Paint</p>").firstChild!, 0, undefined, 5);
    const owner = document.querySelector<HTMLButtonElement>(".tb.color")!;
    owner.focus();
    owner.click();
    key({ key: "ArrowDown" }, owner);
    key({ key: "ArrowRight" }, document.activeElement!);
    const swatch = document.activeElement!;
    expect(swatch.getAttribute("aria-label")).toMatch(/^Text /);
    expect(swatch.previousElementSibling?.getAttribute("role")).toBe("menuitemradio");
    expect(withExec(() => key({ key: "Enter" }, swatch))).toHaveBeenCalledWith("foreColor", false, expect.anything());
  });

  it("turns full width on from the keyboard, keeping the focus on the switch", () => {
    Object.assign((globalThis as unknown as { gadget: GadgetStub }).gadget, { setSettings: vi.fn(async () => ({})) });
    const owner = document.querySelector<HTMLButtonElement>(".tb.aa")!;
    owner.focus();
    owner.click();
    key({ key: "ArrowDown" }, owner);
    key({ key: "End" }, document.activeElement!);
    const toggle = document.activeElement!;
    expect([toggle.getAttribute("role"), toggle.getAttribute("aria-checked")]).toEqual(["menuitemcheckbox", "false"]);
    key({ key: "Enter" }, toggle);
    expect(document.querySelector(".page")!.classList.contains("wide")).toBe(true);
    expect([document.activeElement!.getAttribute("role"), document.activeElement!.getAttribute("aria-checked")]).toEqual(["menuitemcheckbox", "true"]);
    key({ key: "Enter" }, document.activeElement!);
    key({ key: "Escape" }, document.activeElement!);
  });

  // A release outside the frame never reaches it: a margin sweep can't stay live and select on.
  it("ends a margin sweep released outside the frame", () => {
    const canvas = document.querySelector<HTMLElement>("main.canvas")!;
    const press = () => canvas.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: -1, clientY: 0 }));
    const move = (buttons: number) => window.dispatchEvent(new MouseEvent("mousemove", { clientX: -1, clientY: 40, buttons }));
    press();
    window.dispatchEvent(new Event("blur"));
    move(1);
    expect(document.body.classList.contains("blk-sweeping")).toBe(false);
    press();
    move(0);
    move(1);
    expect(document.body.classList.contains("blk-sweeping")).toBe(false);
  });
});

describe("focus", () => {
  let revision = 300;
  const ids = () => Array.from(editor().children, (n) => n.getAttribute("data-block-id")!);
  const block = (id: string) => editor().querySelector<HTMLElement>(`[data-block-id="${id}"]`)!;
  const canvas = () => document.querySelector<HTMLElement>("main.canvas")!;
  // The user puts the caret there, or selects from there to the end, with a click in the editor.
  const select = (node: Node, start: number, endNode = node, end = start) => {
    if (editor().tabIndex < 0) editor().tabIndex = 0;
    editor().focus();
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(endNode, end);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    for (const type of ["mousedown", "mouseup", "click"]) editor().dispatchEvent(new MouseEvent(type, { cancelable: true }));
  };
  const reported = (focus: GadgetFocus | null) => vi.waitFor(() => expect(host.reportFocus.mock.lastCall?.[0]).toEqual(focus));
  // Past the reporter's quiet period (150ms): an absence -- of a report, of a save -- has no event to await.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
  // A collaborator rewrites the to-do list block fl.
  const rewriteList = (html: string) => subscriber.operation({ type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0, upserts: [{ id: "fl", html, version: revision }], deletedIds: [], order: ids() });

  beforeAll(() => {
    Element.prototype.animate ??= () => ({ finished: Promise.resolve(), cancel() {} }) as unknown as Animation;
    Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect ??= () => new DOMRect();
    const blocks = [
      ["fh", "<h2>Section</h2>"], ["fp1", "<p>Plain words</p>"], ["fp2", "<p>Second line</p>"],
      ["ft", "<table><thead><tr><th>Name</th><th>Role</th></tr></thead><tbody><tr><td>Ada</td><td>Eng</td></tr></tbody></table>"],
      ["fl", '<ul class="checklist"><li>Buy milk</li><li data-checked="true">Ship it</li></ul>'],
      ["fi", '<p><img class="doc-image" src="data:image/png;base64,AA" alt="Chart" style="width: 320px;"></p>'],
      ["fi2", '<p>From <img class="doc-image" src="data:image/png;base64,AA" alt="Before" style="width: 80px;"> to <img class="doc-image" src="data:image/png;base64,AA" alt="After" style="width: 120px;"></p>'],
      ["fh2", "<h3>Later</h3>"],
    ];
    subscriber.operation({ type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0, upserts: blocks.map(([id, html]) => ({ id: id!, html: html!, version: 1 })), deletedIds: [], order: [...ids(), ...blocks.map(([id]) => id!)] });
  });

  it("reports the caret's block under its heading, and the words selected in it", async () => {
    const words = block("fp1").firstChild!;
    select(words, 2);
    await reported({ anchor: "block/fp1", label: "Section › “Plain words”", context: "Plain words" });
    select(words, 6, words, 11);
    await reported({ anchor: "block/fp1", label: "Section › “words”", context: "words" });
    select(block("fh").firstChild!, 3);
    await reported({ anchor: "block/fh", label: "Section", context: "Section" });
  });

  it("reports a table cell and a to-do item by their position", async () => {
    select(block("ft").querySelectorAll("td")[1]!.firstChild!, 1);
    await reported({ anchor: "block/ft#r1c1", label: "Section › Table › row 2, column 2", context: "Eng" });
    select(block("fl").children[1]!.firstChild!, 0);
    await reported({ anchor: "block/fl#item1", label: "Section › “Ship it”", context: "[x] Ship it" });
  });

  // Ticking a to-do leaves the caret where it was, but the item is what the user is working on.
  it("reports a to-do item ticked, the caret staying put, until the user types or scrolls it away", async () => {
    const words = block("fp1").firstChild!, item = block("fl").children[1]! as HTMLElement;
    const tick = () => { for (const type of ["mousedown", "mouseup", "click"]) item.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 4 })); };
    const caret = { anchor: "block/fp1", label: "Section › “Plain words”", context: "Plain words" };
    select(words, 2);
    await reported(caret);
    tick();
    expect(item.hasAttribute("data-checked")).toBe(false);
    expect(getSelection()!.getRangeAt(0)).toMatchObject({ startContainer: words, startOffset: 2 });
    await reported({ anchor: "block/fl#item1", label: "Section › “Ship it”", context: "[ ] Ship it" });
    tick();
    expect(item.getAttribute("data-checked")).toBe("true");
    await reported({ anchor: "block/fl#item1", label: "Section › “Ship it”", context: "[x] Ship it" });
    editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
    await reported(caret);

    tick();
    await reported({ anchor: "block/fl#item1", label: "Section › “Ship it”", context: "[ ] Ship it" });
    const rects = [
      vi.spyOn(canvas(), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600)),
      vi.spyOn(item, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -400, 600, 20)),
      vi.spyOn(block("fh"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, -450, 600, 30)),
      vi.spyOn(block("fh2"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 700, 600, 30)),
    ];
    try {
      canvas().dispatchEvent(new Event("scrollend"));
      canvas().dispatchEvent(new Event("scroll"));
      // The heading being read: the caret's block was left for the item.
      await reported({ anchor: "block/fh", label: "Section" });
    } finally {
      for (const rect of rects) rect.mockRestore();
      tick();
    }
  });

  // A nested to-do is a spot of its own, ticked or not apart from the item it is under.
  it("reports a nested to-do item ticked by its place, and navigates back to it", async () => {
    subscriber.operation({ type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0, upserts: [{ id: "fn", html: '<ul class="checklist"><li>Parent<ul class="checklist"><li>Nested task</li></ul></li></ul>', version: 1 }], deletedIds: [], order: [...ids(), "fn"] });
    const item = block("fn").querySelector<HTMLElement>("li li")!;
    const tick = () => { for (const type of ["mousedown", "mouseup", "click"]) item.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 4 })); };
    const spot = { anchor: "block/fn#item0-0", label: "Later › “Nested task”", context: "[x] Nested task" };
    tick();
    try {
      expect(item.getAttribute("data-checked")).toBe("true");
      expect(block("fn").firstElementChild!.hasAttribute("data-checked")).toBe(false);
      await reported(spot);
      const scroll = vi.mocked(Element.prototype.scrollIntoView);
      scroll.mockClear();
      select(block("fp1").firstChild!, 0);
      expect(await navigateTo(spot.anchor)).toBe(true);
      expect(scroll.mock.contexts).toEqual([item]);
      await reported(spot);
    } finally { tick(); }
  });

  // A collaborator's edit of the list puts new items on the page: the one ticked is still the spot,
  // in its place or moved, until it is gone -- not the item that takes its place.
  it("keeps a ticked to-do item the spot through a collaborator's rewrite of its list, until it is gone", async () => {
    const tick = () => { const item = block("fl").children[1]!; for (const type of ["mousedown", "mouseup", "click"]) item.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 4 })); };
    const spot = { anchor: "block/fl#item1", label: "Section › “Ship it”", context: "[x] Ship it" };
    const rects = [
      vi.spyOn(canvas(), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600)),
      vi.spyOn(block("fh"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 30)),
      vi.spyOn(block("fh2"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 700, 600, 30)),
    ];
    try {
      rewriteList('<ul class="checklist"><li>Buy milk</li><li data-checked="true">Ship it</li><li>Write docs</li></ul>');
      // Ticked twice, back as it was: nothing to save.
      tick();
      tick();
      await reported(spot);
      await settle();
      const ticked = block("fl").children[1];
      rewriteList('<ul class="checklist"><li>Buy oat milk</li><li data-checked="true">Ship it</li><li>Write docs</li></ul>');
      await settle();
      // Another element now, in the same place.
      expect(block("fl").children[1]).not.toBe(ticked);
      expect(host.reportFocus.mock.lastCall?.[0]).toEqual(spot);
      rewriteList('<ul class="checklist"><li data-checked="true">Ship it</li><li>Write docs</li></ul>');
      await reported({ ...spot, anchor: "block/fl#item0" });
      // Gone: "Write docs" is in its place now, but isn't what the user ticked.
      rewriteList('<ul class="checklist"><li>Write docs</li></ul>');
      await reported({ anchor: "block/fh", label: "Section" });
      // Of two items alike, the one ticked deleted: the other is its twin, not it.
      rewriteList('<ul class="checklist"><li data-checked="true">Follow up</li><li data-checked="true">Follow up</li></ul>');
      tick();
      tick();
      await reported({ anchor: "block/fl#item1", label: "Section › “Follow up”", context: "[x] Follow up" });
      await settle();
      rewriteList('<ul class="checklist"><li data-checked="true">Follow up</li></ul>');
      await reported({ anchor: "block/fh", label: "Section" });
      // Twins whose ticks a collaborator swapped: neither is surely the one ticked.
      rewriteList('<ul class="checklist"><li>Follow up</li><li data-checked="true">Follow up</li></ul>');
      tick();
      tick();
      await reported({ anchor: "block/fl#item1", label: "Section › “Follow up”", context: "[x] Follow up" });
      await settle();
      rewriteList('<ul class="checklist"><li data-checked="true">Follow up</li><li>Follow up</li></ul>');
      await reported({ anchor: "block/fh", label: "Section" });
      // Twins told apart by their subtasks: the one ticked is followed when the two swap places.
      rewriteList('<ul class="checklist"><li>Follow up<ul class="checklist"><li>Call Ann</li></ul></li><li>Follow up<ul class="checklist"><li>Call Bo</li></ul></li></ul>');
      tick();
      tick();
      await settle();
      const twin = host.reportFocus.mock.lastCall![0]!;
      expect(twin).toMatchObject({ anchor: "block/fl#item1", context: expect.stringContaining("Follow up") });
      rewriteList('<ul class="checklist"><li>Follow up<ul class="checklist"><li>Call Bo</li></ul></li><li>Follow up<ul class="checklist"><li>Call Ann</li></ul></li></ul>');
      await reported({ ...twin, anchor: "block/fl#item0" });
    } finally {
      for (const rect of rects) rect.mockRestore();
      rewriteList('<ul class="checklist"><li>Buy milk</li><li data-checked="true">Ship it</li></ul>');
    }
  });

  it("reports a selection across blocks as their run, with the text selected", async () => {
    select(block("fp1").firstChild!, 6, block("fp2").firstChild!, 6);
    await reported({ anchor: "block/fp1..fp2", label: "Section › “words Second”", context: "words\nSecond" });
  });

  it("reports a picked image by its alt text, never its data", async () => {
    block("fi").querySelector("img")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await reported({ anchor: "block/fi#img0", label: "Section › Image: “Chart”", context: "Image: Chart (320px wide)" });
  });

  it("falls through to the heading being read when a picked image scrolls out of view", async () => {
    const img = block("fi").querySelector("img")!;
    const canvas = document.querySelector(".canvas")!;
    const bar = document.querySelector(".bar")!;
    let imgRect = new DOMRect(40, 120, 320, 200);
    let h1Rect = new DOMRect(40, 60, 400, 32);
    let h2Rect = new DOMRect(40, 420, 400, 32);
    const spies: Array<{ mockRestore(): void }> = [];
    try {
      spies.push(
        vi.spyOn(canvas, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 800, 600)),
        vi.spyOn(bar, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 800, 44)),
        vi.spyOn(img, "getBoundingClientRect").mockImplementation(() => imgRect),
        vi.spyOn(block("fh"), "getBoundingClientRect").mockImplementation(() => h1Rect),
        vi.spyOn(block("fh2"), "getBoundingClientRect").mockImplementation(() => h2Rect),
      );
      // Move focus away from `fi` (picked in the previous test) so picking `fi` emits a fresh report.
      select(block("fp1").firstChild!, 0);
      await reported({ anchor: "block/fp1", label: "Section › “Plain words”", context: "Plain words" });
      img.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      img.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      img.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await reported({ anchor: "block/fi#img0", label: "Section › Image: “Chart”", context: "Image: Chart (320px wide)" });

      // Scroll the picked image above the viewport while heading fh2 ("Later") is at the reading line.
      imgRect = new DOMRect(40, -1300, 320, 200);
      h1Rect = new DOMRect(40, -1400, 400, 32);
      h2Rect = new DOMRect(40, 50, 400, 32);
      canvas.dispatchEvent(new Event("scroll"));
      await reported({ anchor: "block/fh2", label: "Later" });

      // Scrolling back so the picked image overlaps the viewport reports the image again.
      imgRect = new DOMRect(40, 120, 320, 200);
      h1Rect = new DOMRect(40, 60, 400, 32);
      h2Rect = new DOMRect(40, 420, 400, 32);
      canvas.dispatchEvent(new Event("scroll"));
      await reported({ anchor: "block/fi#img0", label: "Section › Image: “Chart”", context: "Image: Chart (320px wide)" });
    } finally {
      for (const s of spies) s.mockRestore();
      block("fp1").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    }
  });

  // Each image of a paragraph is a spot of its own: its anchor leads back to it, and it is reported
  // again as it was picked.
  it("reports which image of a paragraph was picked, and navigates back to it", async () => {
    const after = block("fi2").querySelectorAll("img")[1]!;
    after.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const spot = { anchor: "block/fi2#img1", label: "Section › Image: “After”", context: "Image: After (120px wide)" };
    await reported(spot);
    select(block("fp1").firstChild!, 0);
    await reported({ anchor: "block/fp1", label: "Section › “Plain words”", context: "Plain words" });

    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    scroll.mockClear();
    const measured = vi.spyOn(after, "getBoundingClientRect");
    try {
      expect(await navigateTo(spot.anchor)).toBe(true);
      expect(scroll.mock.contexts).toEqual([after]);
      // The flash is drawn around the image itself.
      expect(measured).toHaveBeenCalled();
      expect(document.querySelector(".ag-layer .focus-flash")).not.toBeNull();
      await reported(spot);
    } finally { measured.mockRestore(); }
    expect(await navigateTo("block/fi#img0")).toBe(true);
    await reported({ anchor: "block/fi#img0", label: "Section › Image: “Chart”", context: "Image: Chart (320px wide)" });
  });

  it("reports selected blocks", async () => {
    select(block("fp1").firstChild!, 0);
    editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await reported({ anchor: "block/fp1", label: "Section › “Plain words”", context: "Plain words" });
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", shiftKey: true, bubbles: true, cancelable: true }));
    await reported({ anchor: "block/fp1..fp2", label: "Section › 2 blocks", context: "Plain words\n\nSecond line" });
  });

  // Pressing Escape on a parent checklist item selects the item and its nested subtasks together;
  // caret focus stays scoped to the parent item, while unit selection includes the selected subtasks.
  it("includes selected subtasks when selecting whole list items", async () => {
    subscriber.operation({
      type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0,
      upserts: [{
        id: "fsub",
        html: '<ul class="checklist"><li data-checked="true">Ship it<ul class="checklist"><li>Notify support</li></ul></li><li>Publish release notes</li></ul>',
        version: 1,
      }],
      deletedIds: [], order: [...ids(), "fsub"],
    });
    const firstItem = block("fsub").children[0]!;
    select(firstItem.firstChild!, 0);
    await reported({ anchor: "block/fsub#item0", label: "Later › “Ship it”", context: "[x] Ship it" });
    editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await reported({ anchor: "block/fsub#item0", label: "Later › “Ship it”", context: "[x] Ship it\n  [ ] Notify support" });
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", shiftKey: true, bubbles: true, cancelable: true }));
    await reported({ anchor: "block/fsub", label: "Later › 2 items", context: "[x] Ship it\n  [ ] Notify support\n[ ] Publish release notes" });
    subscriber.operation({
      type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0,
      upserts: [], deletedIds: ["fsub"], order: ids().filter((id) => id !== "fsub"),
    });
  });

  // Pressing Escape in a cell of a skewed large table selects the table and reports its unpadded
  // TSV excerpt instead of padding every row to the widest cell via tableToMarkdown().
  it("reports a selected skewed table without padding blowup", async () => {
    const rows = `<tr><td>${"w".repeat(72_000)}</td><td>wide</td></tr>` + "<tr><td>a</td><td>b</td></tr>".repeat(7900);
    subscriber.operation({
      type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0,
      upserts: [{ id: "fskew", html: `<table><tbody>${rows}</tbody></table>`, version: 1 }],
      deletedIds: [], order: [...ids(), "fskew"],
    });
    const cell = block("fskew").querySelector("td")!;
    select(cell.firstChild!, 0);
    await reported({ anchor: "block/fskew#r0c0", label: "Later › Table › row 1, column 1", context: `${"w".repeat(1999)}…` });
    editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await reported({ anchor: "block/fskew", label: `Later › “${"w".repeat(39)}…”`, context: `${"w".repeat(1999)}…` });
    // Clean up so later tests do not carry a 7,900-row table in the shared document.
    subscriber.operation({
      type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0,
      upserts: [], deletedIds: ["fskew"], order: ids().filter((id) => id !== "fskew"),
    });
  });

  // The user clicks into the chat to ask about what they picked: the chip stays.
  it("keeps the spot when the frame loses focus", async () => {
    select(block("fp2").firstChild!, 3);
    const spot = { anchor: "block/fp2", label: "Section › “Second line”", context: "Second line" };
    await reported(spot);
    const calls = host.reportFocus.mock.calls.length;
    editor().blur();
    window.dispatchEvent(new Event("blur"));
    await settle();
    expect(host.reportFocus.mock.calls.length).toBe(calls);
    expect(host.reportFocus.mock.lastCall?.[0]).toEqual(spot);
  });

  // Turning to the chat to ask about "this" frames it; working in the editor again clears the frame.
  it("frames the caret's spot while the frame is away, and a spot navigated to until the user types", async () => {
    const ring = document.querySelector<HTMLElement>(".ag-layer .focus-ring")!;
    const framed = () => ring.classList.contains("show");
    const away = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    try {
      select(block("fp2").firstChild!, 3);
      window.dispatchEvent(new Event("blur"));
      await vi.waitFor(() => expect(framed()).toBe(true));
      window.dispatchEvent(new Event("focus"));
      away.mockReturnValue(true);
      await vi.waitFor(() => expect(framed()).toBe(false));
      // The whole document selected (its bounds on the editor itself): framed as the chip names it.
      select(editor(), 0, editor(), editor().children.length);
      away.mockReturnValue(false);
      window.dispatchEvent(new Event("blur"));
      await vi.waitFor(() => expect(framed()).toBe(true));
    } finally { away.mockRestore(); }
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(framed()).toBe(false));
    expect(await navigateTo("block/fh2")).toBe(true);
    await vi.waitFor(() => expect(framed()).toBe(true));
    // An image above it loads, and the spot moves down: the frame follows.
    const moved = vi.spyOn(block("fh2"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 300, 600, 30));
    try {
      block("fi").querySelector("img")!.dispatchEvent(new Event("load"));
      await vi.waitFor(() => expect(ring.style.transform).toContain("297px"));
    } finally { moved.mockRestore(); }
    editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
    await vi.waitFor(() => expect(framed()).toBe(false));
    // Back where the tests after this one expect the caret.
    select(block("fp2").firstChild!, 3);
    await reported({ anchor: "block/fp2", label: "Section › “Second line”", context: "Second line" });
  });

  // Full width, or another typeface, moves the blocks: the frame moves with its spot.
  it("moves the frame with its spot when the page's settings change", async () => {
    const ring = document.querySelector<HTMLElement>(".ag-layer .focus-ring")!;
    expect(await navigateTo("block/fh2")).toBe(true);
    await vi.waitFor(() => expect(ring.classList.contains("show")).toBe(true));
    const before = { transform: ring.style.transform, width: ring.style.width };
    // Full width: the page widens, and the heading moves up.
    const moved = [
      vi.spyOn(editor(), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 900, 2000)),
      vi.spyOn(block("fh2"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 200, 900, 30)),
    ];
    try {
      subscriber.operation({ type: "settings", senderId: "someone", settings: { font: "sans", wide: true, revision: 13 } });
      await vi.waitFor(() => expect(ring.style.transform).toContain("197px"));
      expect(ring.style.width).not.toBe(before.width);
      // The page's width eases in, and the text reflows on to where it ends.
      const eased = { transform: ring.style.transform, width: ring.style.width };
      moved[0]!.mockReturnValue(new DOMRect(0, 0, 1200, 2000));
      moved[1]!.mockReturnValue(new DOMRect(0, 150, 1200, 30));
      const page = document.querySelector<HTMLElement>(".page")!;
      // Another property's, or a child's, changes nothing.
      transitionEnded(page, "opacity");
      transitionEnded(block("fh2"), "max-width");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect({ transform: ring.style.transform, width: ring.style.width }).toEqual(eased);
      transitionEnded(page, "max-width");
      await vi.waitFor(() => expect(ring.style.transform).toContain("147px"));
      expect(ring.style.width).not.toBe(eased.width);
    } finally {
      for (const spy of moved) spy.mockRestore();
      subscriber.operation({ type: "settings", senderId: "someone", settings: { font: "sans", wide: false, revision: 14 } });
    }
    editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
    await vi.waitFor(() => expect(ring.classList.contains("show")).toBe(false));
    select(block("fp2").firstChild!, 3);
    await reported({ anchor: "block/fp2", label: "Section › “Second line”", context: "Second line" });
  });

  it("refreshes focus when a settings width change and its transition push a picked image offscreen", async () => {
    const img = block("fi").querySelector("img")!;
    const canvas = document.querySelector(".canvas")!;
    const bar = document.querySelector(".bar")!;
    const page = document.querySelector<HTMLElement>(".page")!;
    let imgRect = new DOMRect(40, 641, 320, 200);
    const h1Rect = new DOMRect(40, 60, 400, 32);
    const h2Rect = new DOMRect(40, 920, 400, 32);
    const spies: Array<{ mockRestore(): void }> = [];
    try {
      spies.push(
        vi.spyOn(canvas, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 800, 690)),
        vi.spyOn(bar, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 800, 44)),
        vi.spyOn(img, "getBoundingClientRect").mockImplementation(() => imgRect),
        vi.spyOn(block("fh"), "getBoundingClientRect").mockImplementation(() => h1Rect),
        vi.spyOn(block("fh2"), "getBoundingClientRect").mockImplementation(() => h2Rect),
      );
      // Start in full-width mode, pick the image while it is near the bottom edge (y=641).
      subscriber.operation({ type: "settings", senderId: "someone", settings: { font: "sans", wide: true, revision: 15 } });
      expect(page.classList.contains("wide")).toBe(true);
      img.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await reported({ anchor: "block/fi#img0", label: "Section › Image: “Chart”", context: "Image: Chart (320px wide)" });

      // Collaborator switches from full to normal width; the image stays barely in view while the
      // max-width transition starts, then reflows below the viewport (y=878) when it settles.
      subscriber.operation({ type: "settings", senderId: "someone", settings: { font: "sans", wide: false, revision: 16 } });
      expect(page.classList.contains("wide")).toBe(false);
      await settle();
      imgRect = new DOMRect(40, 878, 320, 200);
      transitionEnded(page, "max-width");
      await reported({ anchor: "block/fh", label: "Section" });

      // A settings change without a CSS transition (e.g. font change) reflows the image back in view.
      imgRect = new DOMRect(40, 520, 320, 200);
      subscriber.operation({ type: "settings", senderId: "someone", settings: { font: "serif", wide: false, revision: 17 } });
      expect(page.dataset.font).toBe("serif");
      await reported({ anchor: "block/fi#img0", label: "Section › Image: “Chart”", context: "Image: Chart (320px wide)" });
    } finally {
      for (const s of spies) s.mockRestore();
      subscriber.operation({ type: "settings", senderId: "someone", settings: { font: "sans", wide: false, revision: 18 } });
      block("fp1").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    }
  });

  it("rechecks caret and ticked-item visibility on layout reflow without changing editor selection", async () => {
    const p = block("fp1"), text = p.firstChild!, item = block("fl").children[1]! as HTMLElement;
    const page = document.querySelector<HTMLElement>(".page")!;
    const bar = document.querySelector(".bar")!;
    let pRect = new DOMRect(40, 595, 600, 24);
    let caretRects: DOMRect[] = [new DOMRect(40, 595, 0, 20)];
    let itemRect = new DOMRect(40, 610, 600, 24);
    const spies: Array<{ mockRestore(): void }> = [];
    try {
      spies.push(
        vi.spyOn(canvas(), "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 800, 680)),
        vi.spyOn(bar, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 800, 44)),
        vi.spyOn(p, "getBoundingClientRect").mockImplementation(() => pRect),
        vi.spyOn(item, "getBoundingClientRect").mockImplementation(() => itemRect),
        vi.spyOn(block("fh"), "getBoundingClientRect").mockImplementation(() => new DOMRect(40, 60, 400, 32)),
        vi.spyOn(block("fh2"), "getBoundingClientRect").mockImplementation(() => new DOMRect(40, 920, 400, 32)),
        vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() => caretRects as unknown as DOMRectList),
      );
      // Even while a no-scroll navigation's 1.5s navScrolling window is still active,
      // clicking into `fp1` takes ownership so reflow visibility checks run immediately.
      expect(await navigateTo("block/fh2")).toBe(true);
      subscriber.operation({ type: "settings", senderId: "someone", settings: { font: "sans", wide: true, revision: 19 } });
      expect(page.classList.contains("wide")).toBe(true);
      select(text, 2);
      await reported({ anchor: "block/fp1", label: "Section › “Plain words”", context: "Plain words" });

      // Collaborator switches full -> normal width; the paragraph stays in view as the transition starts,
      // then reflows to y=753 (below 680 px) when max-width settles, with no scroll event.
      subscriber.operation({ type: "settings", senderId: "someone", settings: { font: "sans", wide: false, revision: 20 } });
      expect(page.classList.contains("wide")).toBe(false);
      await settle();
      pRect = new DOMRect(40, 753, 600, 24);
      caretRects = [new DOMRect(40, 753, 0, 20)];
      transitionEnded(page, "max-width");
      await reported({ anchor: "block/fh", label: "Section" });
      // Editor's own selection is untouched.
      expect(getSelection()!.getRangeAt(0)).toMatchObject({ startContainer: text, startOffset: 2 });

      // A non-transitioned reflow (e.g. font change) also drops a caret pushed behind the sticky toolbar.
      pRect = new DOMRect(40, 595, 600, 24);
      caretRects = [new DOMRect(40, 595, 0, 20)];
      select(text, 2);
      await reported({ anchor: "block/fp1", label: "Section › “Plain words”", context: "Plain words" });
      pRect = new DOMRect(40, 10, 600, 24);
      caretRects = [new DOMRect(40, 10, 0, 20)];
      subscriber.operation({ type: "settings", senderId: "someone", settings: { font: "serif", wide: false, revision: 21 } });
      await reported({ anchor: "block/fh", label: "Section" });
      expect(getSelection()!.getRangeAt(0)).toMatchObject({ startContainer: text, startOffset: 2 });

      // A resize in the same frame as typing defers visibility checking until keepCaretVisible() runs.
      pRect = new DOMRect(40, 595, 600, 24);
      caretRects = [new DOMRect(40, 595, 0, 20)];
      select(text, 2);
      await reported({ anchor: "block/fp1", label: "Section › “Plain words”", context: "Plain words" });
      const scrollSpy = vi.spyOn(canvas(), "scrollTop", "set").mockImplementation(() => {
        pRect = new DOMRect(40, 520, 600, 24);
        caretRects = [new DOMRect(40, 520, 0, 20)];
      });
      try {
        editor().dispatchEvent(new Event("input", { bubbles: true }));
        pRect = new DOMRect(40, 753, 600, 24);
        caretRects = [new DOMRect(40, 753, 0, 20)];
        window.dispatchEvent(new Event("resize"));
        await settle();
        expect(scrollSpy).toHaveBeenCalled();
        expect(host.reportFocus.mock.lastCall?.[0]).toEqual({ anchor: "block/fp1", label: "Section › “Plain words”", context: "Plain words" });
      } finally {
        scrollSpy.mockRestore();
      }

      // A resize during an in-flight block slide animation defers until the slide settles.
      const slide = Promise.withResolvers<void>();
      const animSpy = vi.spyOn(Element.prototype, "animate").mockImplementation(() => ({ finished: slide.promise, cancel() {} }) as unknown as Animation);
      const chSpy = vi.spyOn(canvas(), "clientHeight", "get").mockReturnValue(680);
      try {
        // Trigger an agent edit that shifts `fp1` from y=645 to y=450 so settle() starts a blk-flip slide.
        let measureCount = 0;
        spies[2]!.mockRestore();
        spies[2] = vi.spyOn(p, "getBoundingClientRect").mockImplementation(() => {
          if (++measureCount === 1) return new DOMRect(40, 645, 600, 24);
          return pRect;
        });
        pRect = new DOMRect(40, 450, 600, 24);
        caretRects = [new DOMRect(40, 450, 0, 20)];
        subscriber.operation({
          type: "operation", senderId: "agent", revision: ++revision, title: "Doc", lastModified: 0,
          upserts: [{ id: "fh", html: "<h2>Section</h2>", version: 2 }],
          deletedIds: [], order: ids(),
        });
        expect(animSpy).toHaveBeenCalled();
        // Mid-slide: resize does not clear focus while the block is sliding; once the slide lands
        // with the caret offscreen, rideAlong's completion replays the check and reports the heading.
        pRect = new DOMRect(40, 720, 600, 24);
        caretRects = [new DOMRect(40, 720, 0, 20)];
        window.dispatchEvent(new Event("resize"));
        await settle();
        expect(host.reportFocus.mock.lastCall?.[0]).toEqual({ anchor: "block/fp1", label: "Section › “Plain words”", context: "Plain words" });
        pRect = new DOMRect(40, 753, 600, 24);
        caretRects = [new DOMRect(40, 753, 0, 20)];
        slide.resolve();
        await reported({ anchor: "block/fh", label: "Section" });
      } finally {
        slide.resolve();
        animSpy.mockRestore();
        chSpy.mockRestore();
      }

      // A ticked to-do item pushed below the viewport by a resize also falls back to the heading.
      for (const type of ["mousedown", "mouseup", "click"]) item.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 4 }));
      await reported({ anchor: "block/fl#item1", label: "Section › “Ship it”", context: "[ ] Ship it" });
      itemRect = new DOMRect(40, 760, 600, 24);
      window.dispatchEvent(new Event("resize"));
      await reported({ anchor: "block/fh", label: "Section" });
    } finally {
      for (const s of spies) s.mockRestore();
      subscriber.operation({ type: "settings", senderId: "someone", settings: { font: "sans", wide: false, revision: 22 } });
      for (const type of ["mousedown", "mouseup", "click"]) item.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 4 }));
      select(block("fp2").firstChild!, 3);
      await reported({ anchor: "block/fp2", label: "Section › “Second line”", context: "Second line" });
    }
  });

  it("clears the focus ring when a collaborator deletes the navigated block", async () => {
    const ring = document.querySelector<HTMLElement>(".ag-layer .focus-ring")!;
    subscriber.operation({
      type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0,
      upserts: [{ id: "fdel", html: "<p>Budget</p>", version: 1 }],
      deletedIds: [], order: [...ids(), "fdel"],
    });
    expect(await navigateTo("block/fdel")).toBe(true);
    await vi.waitFor(() => expect(ring.classList.contains("show")).toBe(true));
    subscriber.operation({
      type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0,
      upserts: [], deletedIds: ["fdel"], order: ids().filter((id) => id !== "fdel"),
    });
    await vi.waitFor(() => expect(ring.classList.contains("show")).toBe(false));
  });

  it("reports the heading being read once the caret's block is scrolled out of view", async () => {
    const rects = [
      vi.spyOn(canvas(), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600)),
      vi.spyOn(block("fp2"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, -400, 600, 20)),
      vi.spyOn(block("fh"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, -450, 600, 30)),
      vi.spyOn(block("fh2"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 700, 600, 30)),
    ];
    try {
      canvas().dispatchEvent(new Event("scrollend"));
      canvas().dispatchEvent(new Event("scroll"));
      await reported({ anchor: "block/fh", label: "Section" });
      // Above the first heading there is nothing more specific than the document.
      rects[2]!.mockReturnValue(new DOMRect(0, 100, 600, 30));
      canvas().dispatchEvent(new Event("scroll"));
      await reported(null);
    } finally {
      for (const rect of rects) rect.mockRestore();
    }
  });

  it("keeps a multi-block selection reported while any selection rect stays in view, and clears it once scrolled into a gap or past", async () => {
    const start = block("fp1"), end = block("fh2");
    select(start.firstChild!, 0, end.firstChild!, (end.textContent ?? "").length);
    await vi.waitFor(() => expect(host.reportFocus.mock.lastCall?.[0]).toMatchObject({ anchor: "block/fp1..fh2" }));
    const rects = [
      vi.spyOn(canvas(), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600)),
      vi.spyOn(start, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -1200, 600, 20)),
      vi.spyOn(end, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 420, 600, 30)),
      vi.spyOn(block("fh"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, -1250, 600, 30)),
    ];
    let clientRects: DOMRect[] = [new DOMRect(0, -1200, 600, 20), new DOMRect(0, 420, 600, 30)];
    const rangeRects = vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() => clientRects as unknown as DOMRectList);
    try {
      // Start block is offscreen above, but the trailing selection rect is still in view.
      canvas().dispatchEvent(new Event("scroll"));
      await settle();
      expect(host.reportFocus.mock.lastCall?.[0]).toMatchObject({ anchor: "block/fp1..fh2" });
      // Individual rects straddle the viewport (one above, one below) or only a zero-width caret rect sits in view:
      // selection is no longer in view.
      clientRects = [new DOMRect(0, -1200, 600, 20), new DOMRect(0, 100, 0, 20), new DOMRect(1200, 100, 600, 20), new DOMRect(0, 900, 600, 30)];
      canvas().dispatchEvent(new Event("scroll"));
      await reported({ anchor: "block/fh", label: "Section" });
      // Re-select and exercise the empty-clientRects fallback (block..end span).
      select(start.firstChild!, 0, end.firstChild!, (end.textContent ?? "").length);
      await vi.waitFor(() => expect(host.reportFocus.mock.lastCall?.[0]).toMatchObject({ anchor: "block/fp1..fh2" }));
      clientRects = [];
      canvas().dispatchEvent(new Event("scroll"));
      await settle();
      expect(host.reportFocus.mock.lastCall?.[0]).toMatchObject({ anchor: "block/fp1..fh2" });
      rects[2]!.mockReturnValue(new DOMRect(0, -40, 600, 30));
      canvas().dispatchEvent(new Event("scroll"));
      await reported({ anchor: "block/fh2", label: "Later" });
    } finally {
      rangeRects.mockRestore();
      for (const rect of rects) rect.mockRestore();
    }
  });

  it("clears a collapsed table-cell caret once the cell scrolls out of view while the table remains visible", async () => {
    const table = block("ft");
    const cell = table.querySelector("td")!;
    select(cell.firstChild!, 1);
    await vi.waitFor(() => expect(host.reportFocus.mock.lastCall?.[0]).toMatchObject({ anchor: "block/ft#r1c0" }));
    let clientRects: DOMRect[] = [new DOMRect(40, -640, 0, 18)];
    const rects = [
      vi.spyOn(canvas(), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600)),
      vi.spyOn(table, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -650, 600, 1600)),
      vi.spyOn(cell, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -640, 200, 28)),
      vi.spyOn(block("fh"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, -700, 600, 30)),
      vi.spyOn(block("fh2"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 950, 600, 30)),
    ];
    const rangeRects = vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() => clientRects as unknown as DOMRectList);
    try {
      // Collapsed caret rect (zero width, positive height) is above the viewport even though the table spans the viewport.
      canvas().dispatchEvent(new Event("scroll"));
      await reported({ anchor: "block/fh", label: "Section" });
      // Re-select and exercise the empty-clientRects fallback (checks cell bounds rather than the whole table).
      select(cell.firstChild!, 1);
      await vi.waitFor(() => expect(host.reportFocus.mock.lastCall?.[0]).toMatchObject({ anchor: "block/ft#r1c0" }));
      clientRects = [];
      canvas().dispatchEvent(new Event("scroll"));
      await reported({ anchor: "block/fh", label: "Section" });
      // A boxless list item (display: contents, 0x0 rect) falls back to the caret line / list rather than treating (0,0,0,0) as visible.
      const list = block("fl"), li = list.children[0] as HTMLElement;
      const br = document.createElement("br");
      li.append(br);
      const liRect = vi.spyOn(li, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 0, 0));
      const brRect = vi.spyOn(br, "getBoundingClientRect").mockReturnValue(new DOMRect(40, -200, 0, 18));
      const listRect = vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -220, 600, 60));
      try {
        select(li, li.childNodes.length - 1);
        await vi.waitFor(() => expect(host.reportFocus.mock.lastCall?.[0]).toMatchObject({ anchor: "block/fl#item0" }));
        canvas().dispatchEvent(new Event("scroll"));
        await reported({ anchor: "block/fh", label: "Section" });
      } finally {
        liRect.mockRestore(); brRect.mockRestore(); listRect.mockRestore();
        br.remove();
      }
    } finally {
      rangeRects.mockRestore();
      for (const rect of rects) rect.mockRestore();
    }
  });

  it("declines navigating to a block once a collaborator hides it and clears an active ring", async () => {
    const ring = document.querySelector(".ag-layer .focus-ring") as HTMLElement;
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    subscriber.operation({
      type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0,
      upserts: [{ id: "fhid", html: "<p>Visible first</p>", version: 1 }],
      deletedIds: [], order: [...ids(), "fhid"],
    });
    expect(await navigateTo("block/fhid")).toBe(true);
    await vi.waitFor(() => expect(ring.classList.contains("show")).toBe(true));
    subscriber.operation({
      type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0,
      upserts: [{ id: "fhid", html: "<p hidden>Now hidden</p>", version: 2 }],
      deletedIds: [], order: ids(),
    });
    await vi.waitFor(() => expect(ring.classList.contains("show")).toBe(false));
    scroll.mockClear();
    const reportsBefore = host.reportFocus.mock.calls.length;
    expect(await navigateTo("block/fhid")).toBe(false);
    expect(scroll).not.toHaveBeenCalled();
    expect(host.reportFocus.mock.calls.length).toBe(reportsBefore);
    expect(ring.classList.contains("show")).toBe(false);
    subscriber.operation({
      type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0,
      upserts: [], deletedIds: ["fhid"], order: ids().filter((id) => id !== "fhid"),
    });
  });

  it("reopens display:contents blocks using padded/margined scroll bounds, places flash and ring, and preserves real zero-size boxes", async () => {
    subscriber.operation({
      type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0,
      upserts: [
        { id: "fdc", html: '<p style="display:contents">Boxless content</p>', version: 1 },
        { id: "fdch", html: '<h3 style="display:contents;scroll-margin-top:68px">Boxless heading</h3>', version: 1 },
        { id: "fz", html: '<p style="width:0;height:0;overflow:clip"><span>Clipped</span></p>', version: 1 },
      ],
      deletedIds: [], order: [...ids(), "fdc", "fdch", "fz"],
    });
    const dc = block("fdc"), dch = block("fdch"), fz = block("fz");
    const ring = document.querySelector(".ag-layer .focus-ring") as HTMLElement;
    const scrollIntoView = vi.mocked(Element.prototype.scrollIntoView);
    const origScrollTo = canvas().scrollTo;
    const scrollTo = vi.fn();
    canvas().scrollTo = scrollTo;
    const origPad = canvas().style.scrollPaddingTop;
    canvas().style.scrollPaddingTop = "72px";
    const rects = [
      vi.spyOn(canvas(), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 400)),
      vi.spyOn(document.querySelector(".page")!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 1200)),
      vi.spyOn(dc, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 0, 0)),
      vi.spyOn(dch, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 0, 0)),
      vi.spyOn(fz, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 0, 0)),
      vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 620, 180, 20)),
    ];
    try {
      expect(await navigateTo("block/fdc")).toBe(true);
      // Centered in padded viewport [72, 400 - 96] (height 232): inset = 72 + (232 - 20)/2 = 178 -> top = 620 - 178 = 442.
      expect(scrollTo).toHaveBeenCalledWith({ top: 442, behavior: "smooth" });
      const flashEl = document.querySelector(".ag-layer .focus-flash") as HTMLElement;
      expect(flashEl.style.transform).toContain("617px");
      await vi.waitFor(() => expect(ring.style.transform).toContain("617px"));
      await reported({ anchor: "block/fdc", label: "Later › “Boxless content”", context: "Boxless content" });
      // Boxless heading aligns below scroll-padding-top (72) + scroll-margin-top (68) = 140 -> top = 620 - 140 = 480.
      scrollTo.mockClear();
      expect(await navigateTo("block/fdch")).toBe(true);
      expect(scrollTo).toHaveBeenCalledWith({ top: 480, behavior: "smooth" });
      // Real zero-size box (not display:contents) still uses native scrollIntoView.
      scrollTo.mockClear();
      scrollIntoView.mockClear();
      expect(await navigateTo("block/fz")).toBe(true);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollTo).not.toHaveBeenCalled();
    } finally {
      canvas().style.scrollPaddingTop = origPad;
      canvas().scrollTo = origScrollTo;
      for (const rect of rects) rect.mockRestore();
      subscriber.operation({
        type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0,
        upserts: [], deletedIds: ["fdc", "fdch", "fz"], order: ids().filter((id) => !["fdc", "fdch", "fz"].includes(id)),
      });
    }
  });

  it("clears the navigation press guard only for the matching pointer or when the tab hides", async () => {
    const p = block("fp2");
    const ptr = (type: string, pointerId: number, buttons: number) =>
      Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, buttons }), { pointerId });
    // Touch press (pointerId 5) is not cleared by an unrelated mouse hover (pointerId 1, buttons 0).
    p.dispatchEvent(ptr("pointerdown", 5, 1));
    p.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, buttons: 1 }));
    window.dispatchEvent(ptr("pointermove", 1, 0));
    expect(await navigateTo("block/fh2")).toBe(false);
    window.dispatchEvent(ptr("pointermove", 5, 0));
    expect(await navigateTo("block/fh2")).toBe(true);

    p.dispatchEvent(ptr("pointerdown", 7, 1));
    window.dispatchEvent(ptr("lostpointercapture", 1, 0));
    expect(await navigateTo("block/fh")).toBe(false);
    window.dispatchEvent(ptr("lostpointercapture", 7, 0));
    expect(await navigateTo("block/fh")).toBe(true);

    p.dispatchEvent(ptr("pointerdown", 9, 1));
    expect(await navigateTo("block/fh2")).toBe(false);
    const hiddenSpy = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      document.dispatchEvent(new Event("visibilitychange"));
    } finally {
      hiddenSpy.mockRestore();
    }
    expect(await navigateTo("block/fh2")).toBe(true);
  });
  it("navigates to a cell, an item, a heading or a run without touching the document", async () => {
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    const { gadget } = globalThis as unknown as { gadget: GadgetStub };
    const html = editor().innerHTML, saves = vi.mocked(gadget.applyOperation).mock.calls.length, active = document.activeElement;
    const caret = getSelection()!.getRangeAt(0).cloneRange();
    scroll.mockClear();
    expect(await navigateTo("block/ft#r1c0")).toBe(true);
    expect(scroll.mock.contexts).toEqual([block("ft").querySelector("td")]);
    expect(scroll).toHaveBeenLastCalledWith({ behavior: "smooth", block: "center" });
    expect(document.querySelector(".ag-layer .focus-flash")).not.toBeNull();
    await reported({ anchor: "block/ft#r1c0", label: "Section › Table › row 2, column 1", context: "Ada" });
    expect(await navigateTo("block/fl#item0")).toBe(true);
    await reported({ anchor: "block/fl#item0", label: "Section › “Buy milk”", context: "[ ] Buy milk" });
    expect(await navigateTo("block/fh2")).toBe(true);
    expect(scroll).toHaveBeenLastCalledWith({ behavior: "smooth", block: "start" });
    await reported({ anchor: "block/fh2", label: "Later", context: "Later" });
    expect(await navigateTo("block/fp2..fp1")).toBe(true);
    await reported({ anchor: "block/fp1..fp2", label: "Section › 2 blocks", context: "Plain words\nSecond line" });
    // A cell or item no longer there leaves its table or list.
    expect(await navigateTo("block/ft#r9c9")).toBe(true);
    await reported({ anchor: "block/ft", label: "Section › “Name Role Ada Eng”", context: "Name\tRole\nAda\tEng" });
    expect(await navigateTo("block/fl#item7")).toBe(true);
    await reported({ anchor: "block/fl", label: "Section › “Buy milk Ship it”", context: "Buy milk\nShip it" });

    await settle();
    expect(editor().innerHTML).toBe(html);
    expect(vi.mocked(gadget.applyOperation).mock.calls.length).toBe(saves);
    expect(document.activeElement).toBe(active);
    const range = getSelection()!.getRangeAt(0);
    expect([range.startContainer, range.startOffset]).toEqual([caret.startContainer, caret.startOffset]);
  });

  it("refuses an anchor that names nothing on the page", async () => {
    const calls = host.reportFocus.mock.calls.length;
    for (const anchor of ["block/gone", "block/fp1..gone", 'block/"],*,[x', "block/", "block/fp1#r1", "block/fp1#item", "block/a b", "slide/fp1", "block/fp1..fp2..fh", "", 42, null, { toString: () => "block/fp1" }]) {
      expect(await navigateTo(anchor)).toBe(false);
    }
    expect(host.reportFocus.mock.calls.length).toBe(calls);
  });

  // Every block is at the top in jsdom, so a navigation never scrolls: as with a spot already in
  // view, only the user's own intent to scroll ends it.
  it("leaves a spot navigated to once the user scrolls, clicks or edits elsewhere", async () => {
    await navigateTo("block/fh2");
    await reported({ anchor: "block/fh2", label: "Later", context: "Later" });
    canvas().dispatchEvent(new Event("scroll"));
    await settle();
    expect(host.reportFocus.mock.lastCall?.[0]).toEqual({ anchor: "block/fh2", label: "Later", context: "Later" });
    canvas().dispatchEvent(new WheelEvent("wheel", { deltaY: 200 }));
    canvas().dispatchEvent(new Event("scroll"));
    // The last heading is the one being read.
    await reported({ anchor: "block/fh2", label: "Later" });

    await navigateTo("block/fh2");
    select(block("fp1").firstChild!, 1);
    await reported({ anchor: "block/fp1", label: "Section › “Plain words”", context: "Plain words" });

    // Dictation or an IME edits the caret's block without a key or a click.
    getSelection()!.collapse(block("fp2").firstChild!, 2);
    await navigateTo("block/fh2");
    await reported({ anchor: "block/fh2", label: "Later", context: "Later" });
    editor().dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    await reported({ anchor: "block/fp2", label: "Section › “Second line”", context: "Second line" });
  });

  it("leaves a spot navigated to once the user drags the scrollbar", async () => {
    await navigateTo("block/fh2");
    await reported({ anchor: "block/fh2", label: "Later", context: "Later" });
    const width = vi.spyOn(canvas(), "clientWidth", "get").mockReturnValue(785);
    try {
      canvas().dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 790, clientY: 10 }));
      canvas().dispatchEvent(new Event("scroll"));
      await reported({ anchor: "block/fh2", label: "Later" });
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0 }));
    } finally {
      width.mockRestore();
    }
  });

  it("keeps the navigated focus and ring across a collaborator reflow and browser scroll anchoring", async () => {
    await navigateTo("block/fp2");
    await reported({ anchor: "block/fp2", label: "Section › “Second line”", context: "Second line" });
    const ring = document.querySelector<HTMLElement>(".ag-layer .focus-ring")!;
    await vi.waitFor(() => expect(ring.classList.contains("show")).toBe(true));
    // The navigation's scroll finishes.
    canvas().dispatchEvent(new Event("scrollend"));
    // A collaborator lengthens a block above fp2, and the browser's scroll anchoring adjusts scrollTop.
    subscriber.operation({
      type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0,
      upserts: [{ id: "fp1", html: `<p>${"Longer paragraph above. ".repeat(40)}</p>`, version: 2 }],
      deletedIds: [], order: ids(),
    });
    canvas().dispatchEvent(new Event("scroll"));
    await settle();
    expect(ring.classList.contains("show")).toBe(true);
    expect(host.reportFocus.mock.lastCall?.[0]).toEqual({ anchor: "block/fp2", label: "Section › “Second line”", context: "Second line" });
    // A real user scroll still leaves the navigated spot.
    canvas().dispatchEvent(new WheelEvent("wheel", { deltaY: 200 }));
    canvas().dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(ring.classList.contains("show")).toBe(false));
    // Restore fp1 to its original text for later tests.
    subscriber.operation({
      type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0,
      upserts: [{ id: "fp1", html: "<p>Plain words</p>", version: 3 }],
      deletedIds: [], order: ids(),
    });
  });

  // Workshop forgets its last report as it navigates: the spot comes back even when unchanged.
  it("reports the spot navigated to even when it was the last report", async () => {
    await navigateTo("block/fh2");
    await reported({ anchor: "block/fh2", label: "Later", context: "Later" });
    const count = host.reportFocus.mock.calls.length;
    expect(await navigateTo("block/fh2")).toBe(true);
    expect(host.reportFocus.mock.calls.length).toBe(count + 1);
    expect(host.reportFocus.mock.lastCall?.[0]).toEqual({ anchor: "block/fh2", label: "Later", context: "Later" });
  });

  it("keeps a link being written where it is when the host navigates", async () => {
    select(block("fp1").firstChild!, 0, block("fp1").firstChild!, 5);
    editor().dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
    const input = document.querySelector<HTMLInputElement>(".link-pop input")!;
    expect(document.activeElement).toBe(input);
    input.value = "https://draft.example";
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    scroll.mockClear();
    expect(await navigateTo("block/fh2")).toBe(false);
    expect(document.querySelector<HTMLInputElement>(".link-pop input")).toBe(input);
    expect(input.value).toBe("https://draft.example");
    expect(scroll).not.toHaveBeenCalled();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.querySelector(".link-pop")).toBeNull());
  });

  // A mouse-opened toolbar menu leaves keyboard focus outside the popover; navigation declines so
  // scrolling doesn't close it, and closing the menu restores the on-screen focus report.
  it("declines navigation while a mouse-opened toolbar menu is open, then restores focus when closed", async () => {
    await navigateTo("block/fh2");
    await reported({ anchor: "block/fh2", label: "Later", context: "Later" });
    const alignBtn = document.querySelector<HTMLButtonElement>(".tb.align")!;
    alignBtn.click();
    expect(document.querySelector(".pop")).not.toBeNull();
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    scroll.mockClear();
    host.reportFocus.mockClear();
    expect(await navigateTo("block/fp1")).toBe(false);
    expect(document.querySelector(".pop")).not.toBeNull();
    expect(scroll).not.toHaveBeenCalled();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector(".pop")).toBeNull());
    await reported({ anchor: "block/fh2", label: "Later", context: "Later" });
  });

  // A word being composed (an IME's candidates showing) stays where it is typed.
  it("refuses to navigate while a word is being composed", async () => {
    select(block("fp2").firstChild!, 3);
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    scroll.mockClear();
    host.reportFocus.mockClear();
    editor().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    try {
      expect(await navigateTo("block/fh2")).toBe(false);
      await settle();
      expect(scroll).not.toHaveBeenCalled();
      expect(host.reportFocus.mock.calls.map(([focus]) => focus?.anchor)).not.toContain("block/fh2");
    } finally {
      editor().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    }
    expect(await navigateTo("block/fh2")).toBe(true);
    await reported({ anchor: "block/fh2", label: "Later", context: "Later" });
  });

  // A collaborator's move of the block being composed in moves the others around it: moved, the
  // browser would drop the composition with no compositionend.
  it("keeps a block being composed in where it is through a remote move", async () => {
    const original = ids();
    const moved = original.filter((id) => id !== "fp2");
    moved.splice(moved.indexOf("fp1"), 0, "fp2");
    const order = (order: string[]) => subscriber.operation({ type: "operation", senderId: "someone", revision: ++revision, title: "Doc", lastModified: 0, upserts: [], deletedIds: [], order });
    select(block("fp2").firstChild!, 3);
    const composed = block("fp2");
    const inserted = vi.spyOn(editor(), "insertBefore");
    editor().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    try {
      order(moved);
      expect(ids()).toEqual(moved);
      expect(inserted).toHaveBeenCalled();
      expect(inserted.mock.calls.map(([node]) => node)).not.toContain(composed);
      expect(block("fp2")).toBe(composed);
    } finally {
      inserted.mockRestore();
      editor().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      order(original);
    }
    expect(ids()).toEqual(original);
    expect(await navigateTo("block/fh2")).toBe(true);
  });

  // A block dragged, an image resized or a sweep under way is not moved out from under the pointer.
  it("refuses to navigate while a press on the page is under way", async () => {
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    scroll.mockClear();
    block("fp1").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    expect(await navigateTo("block/fh2")).toBe(false);
    expect(scroll).not.toHaveBeenCalled();
    window.dispatchEvent(new MouseEvent("mouseup", { button: 0 }));
    expect(await navigateTo("block/fh2")).toBe(true);
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  // The resize handle sits outside the page, so its press is not one on the page.
  it("refuses to navigate while an image is being resized", async () => {
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    block("fi").querySelector("img")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    scroll.mockClear();
    document.querySelector(".img-handle")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    expect(await navigateTo("block/fh2")).toBe(false);
    expect(scroll).not.toHaveBeenCalled();
    window.dispatchEvent(new MouseEvent("pointerup", { button: 0 }));
    expect(await navigateTo("block/fh2")).toBe(true);
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  // A native drag ends the press as it starts (Chromium sends pointercancel after dragstart), yet
  // the pointer still holds what is dragged until it is dropped or the drag ends.
  describe("refuses to navigate while dragging", () => {
    // Returns false when the page claimed the event (as it does a drop it inserts).
    const fire = (target: EventTarget, type: string, text = "", types = ["text/plain"]) => target.dispatchEvent(Object.assign(
      new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }),
      { dataTransfer: { types, items: [], files: [], getData: (kind: string) => kind === "text/plain" ? text : "", setData() {} } },
    ));
    const startDrag = (target: Node) => {
      for (const type of ["pointerdown", "dragstart", "pointercancel"]) fire(target, type);
    };

    it("an image, until the drag ends", async () => {
      const img = block("fi").querySelector("img")!;
      startDrag(img);
      expect(await navigateTo("block/fh2")).toBe(false);
      fire(img, "dragend");
      expect(await navigateTo("block/fh2")).toBe(true);
    });

    it("text, until it is dropped or its drag ends, though its node has left the page", async () => {
      const words = block("fp1").firstChild!;
      startDrag(words);
      expect(await navigateTo("block/fh2")).toBe(false);
      fire(block("fp1"), "drop");
      expect(await navigateTo("block/fh2")).toBe(true);

      startDrag(words);
      expect(await navigateTo("block/fh2")).toBe(false);
      // A collaborator's change takes the dragged text off the page.
      const parent = words.parentNode!;
      words.remove();
      try {
        fire(words, "dragend");
        expect(await navigateTo("block/fh2")).toBe(true);
      } finally { parent.appendChild(words); }
    });

    // A confirmed drag (a drag or dragover came) lasts across the frame's blur: Firefox blurs the
    // frame as the drag crosses to another tab, and the drag can come back.
    it("a confirmed drag, across the frame's blur and however long it takes", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const words = block("fp1").firstChild!;
        startDrag(words);
        fire(words, "drag");
        window.dispatchEvent(new Event("blur"));
        vi.advanceTimersByTime(1000);
        expect(await navigateTo("block/fh2")).toBe(false);
        fire(block("fp1"), "drop");
        expect(await navigateTo("block/fh2")).toBe(true);

        const img = block("fi").querySelector("img")!;
        startDrag(img);
        fire(block("fp2"), "dragover", "", ["application/x-doc-image-move", "text/plain"]);
        window.dispatchEvent(new Event("blur"));
        vi.advanceTimersByTime(1000);
        expect(await navigateTo("block/fh2")).toBe(false);
        fire(img, "dragend");
        expect(await navigateTo("block/fh2")).toBe(true);
      } finally {
        vi.runOnlyPendingTimers();
        vi.useRealTimers();
      }
    });

    // A dragstart that nothing confirms (Chrome for Android can send it alone, and no dragend)
    // ends in a moment by itself, or at the next click.
    it("not once a drag nothing confirmed has had its moment, or a click came", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        startDrag(block("fi").querySelector("img")!);
        expect(await navigateTo("block/fh2")).toBe(false);
        vi.advanceTimersByTime(500);
        expect(await navigateTo("block/fh2")).toBe(true);
        // Something dragged in from outside, passing over, is not that drag.
        fire(block("fp2"), "dragover", "elsewhere");
        expect(await navigateTo("block/fh2")).toBe(true);

        // A drag that moves after its moment (ChromeOS can start one before the pointer moves
        // again) guards once more, and its drop is still this page's own: the browser moves it.
        const words = block("fp1").firstChild!;
        startDrag(words);
        vi.advanceTimersByTime(600);
        expect(await navigateTo("block/fh2")).toBe(true);
        fire(block("fp2"), "dragover", "elsewhere");
        expect(await navigateTo("block/fh2")).toBe(true);
        fire(words, "drag");
        expect(await navigateTo("block/fh2")).toBe(false);
        expect(fire(block("fp2"), "drop", "words")).toBe(true);
        expect(block("fp2").textContent).toBe("Second line");
        expect(await navigateTo("block/fh2")).toBe(true);

        startDrag(block("fp1").firstChild!);
        expect(await navigateTo("block/fh2")).toBe(false);
        fire(block("fp2"), "pointerdown");
        fire(block("fp2"), "pointerup");
        expect(await navigateTo("block/fh2")).toBe(true);
      } finally {
        vi.runOnlyPendingTimers();
        vi.useRealTimers();
      }
    });
  });
});

// A blueprint's preview and its mainline build share storage, each taking a block on from the
// same version its own way. Reconnected to a server rolled back to the other's history, the page
// takes the server's block and revision, whatever versions it had seen.
describe("a reconnect to a diverged history", () => {
  const gadget = () => (globalThis as unknown as { gadget: GadgetStub }).gadget;
  const ids = () => Array.from(editor().children, (n) => n.getAttribute("data-block-id")!);
  const block = (id: string) => editor().querySelector<HTMLElement>(`[data-block-id="${id}"]`)!;
  const send = (revision: number, upsert: StoredBlock) =>
    subscriber.operation({ type: "operation", senderId: "someone", revision, title: "Doc", lastModified: 0, upserts: [upsert], deletedIds: [], order: [...new Set([...ids(), upsert.id])] });
  // The server: the other blocks as the page has them, and `changed` as the other build left it.
  // Done once the block reads `text`.
  const reconnect = async (revision: number, changed: StoredBlock, text = plainText(changed.html)) => {
    vi.mocked(gadget().subscribe).mockImplementationOnce(async (callbacks) => {
      subscriber = callbacks;
      const blocks = ids().map((id) => id === changed.id ? changed : { id, html: block(id).outerHTML, version: 50 });
      return { revision, title: "Doc", lastModified: 0, settings: { font: "sans", wide: false }, blocks };
    });
    (subscriber as SubscriberCallbacks & Disposable)[Symbol.dispose]();
    await vi.waitFor(() => expect(block(changed.id).textContent).toBe(text));
  };
  // Saves now, the server taking the drafts as sent, and returns what was sent once the reply has
  // landed (a macrotask later: the page takes it a few promise turns after the server answers).
  const save = async (revision: number) => {
    const applyOperation = vi.mocked(gadget().applyOperation);
    applyOperation.mockClear();
    applyOperation.mockImplementationOnce(async (op) => ({
      status: "applied", revision, conflicts: [], order: op.order,
      upserts: (op.upserts ?? []).map((b) => ({ id: b.id, html: b.html, version: b.baseVersion + 1 })),
    }));
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    return applyOperation.mock.calls[0]![0];
  };

  beforeAll(() => {
    getSelection()!.removeAllRanges();
    editor().blur();
  });

  it("takes the server's block at the version this page saved, and edits go on from it", async () => {
    send(400, { id: "dv1", html: "<p>base</p>", version: 3 });
    block("dv1").textContent = "preview";
    expect((await save(401)).upserts).toContainEqual({ id: "dv1", html: '<p data-block-id="dv1">preview</p>', baseVersion: 3 });
    await reconnect(401, { id: "dv1", html: "<p>mainline</p>", version: 4 });
    block("dv1").append(" too");
    expect((await save(402)).upserts).toContainEqual({ id: "dv1", html: '<p data-block-id="dv1">mainline too</p>', baseVersion: 4 });
  });

  it("takes the server's older block and revision, and the live edits after them", async () => {
    send(410, { id: "dv2", html: "<p>preview</p>", version: 5 });
    await reconnect(409, { id: "dv2", html: "<p>mainline</p>", version: 4 });
    send(410, { id: "dv2", html: "<p>mainline next</p>", version: 5 });
    expect(block("dv2").textContent).toBe("mainline next");
  });

  it("ignores the old subscription's events and dropped handle once reconnected", async () => {
    send(420, { id: "dv3", html: "<p>preview</p>", version: 5 });
    const old = subscriber as SubscriberCallbacks & Disposable;
    await reconnect(419, { id: "dv3", html: "<p>mainline</p>", version: 4 });
    expect(() => old.operation({ type: "operation", senderId: "someone", revision: 420, title: "Doc", lastModified: 0, upserts: [{ id: "dv3", html: "<p>stale</p>", version: 6 }], deletedIds: [], order: ids() })).toThrow("superseded");
    expect(block("dv3").textContent).toBe("mainline");
    // Still connected: the next event is applied, not held for a reconnect.
    old[Symbol.dispose]();
    send(420, { id: "dv3", html: "<p>mainline next</p>", version: 5 });
    expect(block("dv3").textContent).toBe("mainline next");
  });

  // The save's reply comes only after the reconnect: the snapshot, which doesn't name it, has
  // settled the block, and the late reply confirms nothing.
  it("merges the snapshot over a save still in flight, and the save's late reply changes nothing", async () => {
    send(430, { id: "dv4", html: "<p>alpha</p>", version: 5 });
    const applyOperation = vi.mocked(gadget().applyOperation);
    applyOperation.mockClear();
    let reply!: () => void;
    applyOperation.mockImplementationOnce((op) => new Promise((resolve) => {
      reply = () => resolve({ status: "applied", revision: 431, conflicts: [], order: op.order, upserts: [{ id: "dv4", html: '<p data-block-id="dv4">alpha beta</p>', version: 6 }] });
    }));
    block("dv4").append(" beta");
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(reply).toBeDefined());
    await reconnect(429, { id: "dv4", html: "<p>gamma alpha</p>", version: 4 }, "gamma alpha beta");
    reply();
    // The merged draft is saved on the snapshot's version.
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalledTimes(2));
    expect(applyOperation.mock.calls[1]![0].upserts).toContainEqual({ id: "dv4", html: '<p data-block-id="dv4">gamma alpha beta</p>', baseVersion: 4 });
  });

  // A deletion retired by the reconnect lands on the server after the snapshot was taken, so the
  // snapshot still has the block; the server's echo of it on the new subscription confirms it, or
  // the page would send it again and again.
  it("confirms its own save echoed on the new subscription after the snapshot", async () => {
    send(440, { id: "dv5", html: "<p>gone</p>", version: 1 });
    send(441, { id: "dv6", html: "<p>six</p>", version: 1 });
    const applyOperation = vi.mocked(gadget().applyOperation);
    applyOperation.mockClear();
    let reply!: () => void, sent!: Operation;
    applyOperation.mockImplementationOnce((op) => new Promise((resolve) => {
      sent = op;
      reply = () => resolve({ status: "applied", revision: 443, conflicts: [], order: op.order, deletedIds: ["dv5"] });
    }));
    block("dv5").remove();
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(reply).toBeDefined());
    vi.mocked(gadget().subscribe).mockImplementationOnce(async (callbacks) => {
      subscriber = callbacks;
      const blocks = ids().map((id) => id === "dv6" ? { id, html: "<p>six later</p>", version: 2 } : { id, html: block(id).outerHTML, version: 50 });
      return { revision: 442, title: "Doc", lastModified: 0, settings: { font: "sans", wide: false }, blocks: [...blocks, { id: "dv5", html: "<p>gone</p>", version: 1 }] };
    });
    (subscriber as SubscriberCallbacks & Disposable)[Symbol.dispose]();
    await vi.waitFor(() => expect(block("dv6").textContent).toBe("six later"));
    subscriber.operation({ type: "operation", senderId: sent.senderId, revision: 443, title: "Doc", lastModified: 0, upserts: [], deletedIds: ["dv5"], order: ids() });
    reply();
    // The next save carries only the next edit.
    block("dv6").append(" more");
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalledTimes(2));
    expect(applyOperation.mock.calls[1]![0].deletes).toEqual([]);
    expect(block("dv5")).toBeNull();
  });

  // The same, but the page's next try at the deletion reaches the server before the echo comes:
  // the server, no longer having the block, skips it, and its reply says no more.
  it("forgets a block whose deletion the server skipped, as already deleted", async () => {
    send(460, { id: "dv8", html: "<p>gone</p>", version: 1 });
    send(461, { id: "dv9", html: "<p>nine</p>", version: 1 });
    const applyOperation = vi.mocked(gadget().applyOperation);
    applyOperation.mockClear();
    let reply!: () => void, sent!: Operation;
    applyOperation.mockImplementationOnce((op) => new Promise((resolve) => {
      sent = op;
      reply = () => resolve({ status: "applied", revision: 463, conflicts: [], order: op.order, deletedIds: ["dv8"] });
    }));
    applyOperation.mockImplementationOnce(async (op) => ({ status: "unchanged", revision: 463, conflicts: [], order: op.order }));
    block("dv8").remove();
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(reply).toBeDefined());
    vi.mocked(gadget().subscribe).mockImplementationOnce(async (callbacks) => {
      subscriber = callbacks;
      const blocks = ids().map((id) => id === "dv9" ? { id, html: "<p>nine later</p>", version: 2 } : { id, html: block(id).outerHTML, version: 50 });
      return { revision: 462, title: "Doc", lastModified: 0, settings: { font: "sans", wide: false }, blocks: [...blocks, { id: "dv8", html: "<p>gone</p>", version: 1 }] };
    });
    (subscriber as SubscriberCallbacks & Disposable)[Symbol.dispose]();
    await vi.waitFor(() => expect(block("dv9").textContent).toBe("nine later"));
    reply();
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalledTimes(2));
    expect(applyOperation.mock.calls[1]![0].deletes).toEqual([{ id: "dv8", baseVersion: 1 }]);
    subscriber.operation({ type: "operation", senderId: sent.senderId, revision: 463, title: "Doc", lastModified: 0, upserts: [], deletedIds: ["dv8"], order: ids() });
    block("dv9").append(" more");
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalledTimes(3));
    expect(applyOperation.mock.calls[2]![0].deletes).toEqual([]);
  });

  // A save's reply confirmed the block after this page's earlier save deleted it; that earlier
  // save's echo, coming last, must not forget it again.
  it("keeps a block a later save confirmed over an earlier save's echo deleting it", async () => {
    send(470, { id: "dv10", html: "<p>ten</p>", version: 1 });
    block("dv10").append(" again");
    const { senderId } = await save(472);
    subscriber.operation({ type: "operation", senderId, revision: 471, title: "Doc", lastModified: 0, upserts: [], deletedIds: ["dv10"], order: ids().filter((id) => id !== "dv10") });
    block("dv10").append(" more");
    expect((await save(473)).upserts).toContainEqual({ id: "dv10", html: '<p data-block-id="dv10">ten again more</p>', baseVersion: 2 });
  });

  // A block inserted and undone while its save was retired: the snapshot predates the insertion,
  // so the page looks saved until the save's echo confirms the block, which is then deleted.
  it("deletes a block its own echo confirms after the page undid it", async () => {
    send(489, { id: "dv12", html: "<p>twelve</p>", version: 1 });
    const applyOperation = vi.mocked(gadget().applyOperation);
    applyOperation.mockClear();
    let reply!: () => void, sent!: Operation;
    applyOperation.mockImplementationOnce((op) => new Promise((resolve) => {
      sent = op;
      reply = () => resolve({ status: "applied", revision: 491, conflicts: [], order: op.order, upserts: [{ id: "dv11", html: "<p>new</p>", version: 491 }] });
    }));
    const inserted = Object.assign(document.createElement("p"), { textContent: "new" });
    inserted.dataset.blockId = "dv11";
    editor().append(inserted);
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(reply).toBeDefined());
    inserted.remove();
    await reconnect(490, { id: "dv12", html: "<p>twelve later</p>", version: 2 });
    reply();
    subscriber.operation({ type: "operation", senderId: sent.senderId, revision: 491, title: "Doc", lastModified: 0, upserts: [{ id: "dv11", html: "<p>new</p>", version: 491 }], deletedIds: [], order: [...ids(), "dv11"] });
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalledTimes(2));
    expect(applyOperation.mock.calls[1]![0].deletes).toEqual([{ id: "dv11", baseVersion: 491 }]);
  });

  // A save's reply can confirm a version before its broadcast arrives, so a live snapshot from
  // the same history may still hold an older one.
  it("keeps a block's newer version over an older one in a live snapshot", () => {
    send(500, { id: "dv7", html: "<p>five</p>", version: 5 });
    const blocks = ids().map((id) => id === "dv7" ? { id, html: "<p>four</p>", version: 4 } : { id, html: block(id).outerHTML, version: 50 });
    subscriber.operation({ type: "snapshot", senderId: "someone", document: { revision: 501, title: "Doc", lastModified: 0, blocks } });
    expect(block("dv7").textContent).toBe("five");
  });

  // As above, but a later save of another block has its reply in before the echo: the echo is
  // older than the page's revision, and still the only word on the undone block.
  it("deletes a block its own echo confirms after a later save's reply", async () => {
    send(510, { id: "dv14", html: "<p>fourteen</p>", version: 1 });
    const applyOperation = vi.mocked(gadget().applyOperation);
    applyOperation.mockClear();
    let reply!: () => void, sent!: Operation;
    applyOperation.mockImplementationOnce((op) => new Promise((resolve) => {
      sent = op;
      reply = () => resolve({ status: "applied", revision: 512, conflicts: [], order: op.order, upserts: [{ id: "dv13", html: "<p>new</p>", version: 512 }] });
    }));
    const inserted = Object.assign(document.createElement("p"), { textContent: "new" });
    inserted.dataset.blockId = "dv13";
    editor().append(inserted);
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(reply).toBeDefined());
    inserted.remove();
    await reconnect(511, { id: "dv14", html: "<p>fourteen later</p>", version: 2 });
    reply();
    applyOperation.mockImplementationOnce(async (op) => ({
      status: "applied", revision: 513, conflicts: [], order: op.order,
      upserts: (op.upserts ?? []).map((b) => ({ id: b.id, html: b.html, version: b.baseVersion + 1 })),
    }));
    block("dv14").append(" edited");
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalledTimes(2));
    // A macrotask, for the reply to land before the echo.
    await new Promise((resolve) => setTimeout(resolve, 0));
    subscriber.operation({ type: "operation", senderId: sent.senderId, revision: 512, title: "Doc", lastModified: 0, upserts: [{ id: "dv13", html: "<p>new</p>", version: 512 }], deletedIds: [], order: [...ids(), "dv13"] });
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalledTimes(3));
    expect(applyOperation.mock.calls[2]![0].deletes).toEqual([{ id: "dv13", baseVersion: 512 }]);
  });

  // A block inserted and deleted, both replies in, then the insertion's echo: it must not bring
  // the block back for the page to delete again.
  it("keeps a block deleted over the echo of the save that inserted it", async () => {
    send(520, { id: "dv16", html: "<p>sixteen</p>", version: 1 });
    const inserted = Object.assign(document.createElement("p"), { textContent: "brief" });
    inserted.dataset.blockId = "dv15";
    editor().append(inserted);
    const { senderId } = await save(521);
    inserted.remove();
    expect((await save(522)).deletes).toEqual([{ id: "dv15", baseVersion: 1 }]);
    subscriber.operation({ type: "operation", senderId, revision: 521, title: "Doc", lastModified: 0, upserts: [{ id: "dv15", html: '<p data-block-id="dv15">brief</p>', version: 1 }], deletedIds: [], order: [...ids(), "dv15"] });
    block("dv16").append(" again");
    expect((await save(523)).deletes).toEqual([]);
  });

  // Two blocks deleted, then undone while the deletion was saving; the reply is lost. The
  // reconnect's snapshot says the server took one deletion: that block is saved again. The other
  // deletion was rejected, and the block deleted since by someone else: it goes.
  it("re-creates a block whose deletion was undone while its reply was lost", async () => {
    send(530, { id: "dv17", html: "<p>seventeen</p>", version: 1 });
    send(531, { id: "dv18", html: "<p>before</p>", version: 1 });
    send(532, { id: "dv19", html: "<p>nineteen</p>", version: 1 });
    const undone = [block("dv17"), block("dv19")];
    const applyOperation = vi.mocked(gadget().applyOperation);
    applyOperation.mockClear();
    let reply!: () => void, sent!: Operation;
    applyOperation.mockImplementationOnce((op) => new Promise((resolve) => {
      sent = op;
      reply = () => resolve({ status: "conflict", revision: 533, conflicts: [{ id: "dv19", html: "<p>nineteen edited</p>", version: 2 }], order: op.order, deletedIds: ["dv17"] });
    }));
    for (const node of undone) node.remove();
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(reply).toBeDefined());
    expect(sent.deletes).toEqual([{ id: "dv17", baseVersion: 1 }, { id: "dv19", baseVersion: 1 }]);
    editor().append(...undone);
    vi.mocked(gadget().subscribe).mockImplementationOnce(async (callbacks) => {
      subscriber = callbacks;
      const blocks = ids().filter((id) => id !== "dv17" && id !== "dv19").map((id) => id === "dv18" ? { id, html: "<p>after</p>", version: 2 } : { id, html: block(id).outerHTML, version: 50 });
      return { revision: 534, title: "Doc", lastModified: 0, settings: { font: "sans", wide: false }, lastSave: { seq: sent.seq!, versions: [], deletedIds: ["dv17"] }, blocks };
    });
    (subscriber as SubscriberCallbacks & Disposable)[Symbol.dispose]();
    await vi.waitFor(() => expect(block("dv18").textContent).toBe("after"));
    expect(block("dv17").textContent).toBe("seventeen");
    expect(block("dv19")).toBeNull();
    // The retired save's late reply changes nothing; the save waiting on it then goes out.
    reply();
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalledTimes(2));
    const { upserts, deletes } = applyOperation.mock.calls[1]![0];
    expect(upserts).toEqual([{ id: "dv17", html: '<p data-block-id="dv17">seventeen</p>', baseVersion: 0 }]);
    expect(deletes).toEqual([]);
    expect(block("dv19")).toBeNull();
  });

  // Reply rev N+1 arrives before collaborator broadcast rev N, followed by own echo rev N+1:
  // the stale broadcast must not reorder the DOM or trigger an autosave undoing the confirmed move.
  it("keeps a confirmed move when an older collaborator broadcast arrives before the own echo", async () => {
    send(540, { id: "ro1", html: "<p>one</p>", version: 1 });
    send(541, { id: "ro2", html: "<p>two</p>", version: 1 });
    send(542, { id: "ro3", html: "<p>three</p>", version: 1 });
    const base = ids();
    const i1 = base.indexOf("ro1"), moved = [...base.slice(0, i1), "ro2", "ro1", "ro3", ...base.slice(i1 + 3)];
    const applyOperation = vi.mocked(gadget().applyOperation);
    applyOperation.mockClear();
    applyOperation.mockImplementationOnce(async (op) => ({
      status: "applied", revision: 544, title: "Doc", upserts: [], deletedIds: [], order: moved, conflicts: [],
    }));
    // Move ro2 before ro1 and save at revision 544.
    editor().insertBefore(block("ro2"), block("ro1"));
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalledTimes(1));
    const sent = applyOperation.mock.calls[0]![0];
    // Delayed collaborator broadcast from revision 543 still carries the old order.
    subscriber.operation({ type: "operation", senderId: "someone", revision: 543, title: "Doc", lastModified: 0, upserts: [], deletedIds: [], order: base });
    expect(ids()).toEqual(moved);
    // Own save echo arrives: must not treat DOM as dirty or send a second save.
    subscriber.operation({ type: "operation", senderId: sent.senderId, revision: 544, title: "Doc", lastModified: 0, upserts: [], deletedIds: [], order: moved });
    await new Promise((r) => setTimeout(r, 80));
    expect(ids()).toEqual(moved);
    expect(applyOperation).toHaveBeenCalledTimes(1);
  });

  // Delayed rev-N broadcast inserts unseen block `x` already present in rev-(N+1)'s confirmed
  // ackOrder: batch.added's end-append must not fool unsentMove() into stranding `x` at the end.
  it("places a delayed unseen insert into the newer confirmed order without misreading a local move", async () => {
    send(550, { id: "di1", html: "<p>one</p>", version: 1 });
    send(551, { id: "di2", html: "<p>two</p>", version: 1 });
    send(552, { id: "di3", html: "<p>three</p>", version: 1 });
    const base = ids(), i1 = base.indexOf("di1");
    const confirmedWithX = [...base.slice(0, i1), "di2", "di1", "dix", "di3", ...base.slice(i1 + 3)];
    const oldWithX = [...base.slice(0, i1), "di1", "dix", "di2", "di3", ...base.slice(i1 + 3)];
    const applyOperation = vi.mocked(gadget().applyOperation);
    applyOperation.mockClear();
    applyOperation.mockImplementationOnce(async () => ({
      status: "applied", revision: 554, title: "Doc", upserts: [], deletedIds: [], order: confirmedWithX, conflicts: [],
    }));
    editor().insertBefore(block("di2"), block("di1"));
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalledTimes(1));
    const sent = applyOperation.mock.calls[0]![0];
    // Delayed collaborator rev 553 delivers `dix` with older order: `dix` lands after `di1` per rev 554.
    subscriber.operation({
      type: "operation", senderId: "someone", revision: 553, title: "Doc", lastModified: 0,
      upserts: [{ id: "dix", html: "<p>inserted</p>", version: 1 }], deletedIds: [], order: oldWithX,
    });
    expect(ids()).toEqual(confirmedWithX);
    subscriber.operation({ type: "operation", senderId: sent.senderId, revision: 554, title: "Doc", lastModified: 0, upserts: [], deletedIds: [], order: confirmedWithX });
    await new Promise((r) => setTimeout(r, 80));
    expect(ids()).toEqual(confirmedWithX);
    expect(applyOperation).toHaveBeenCalledTimes(1);
  });

  // With a genuine unsent local move, a delayed unseen insert already in ackOrder still joins its
  // anchor in ackOrder instead of getting locked at the end of the editor.
  it("places a delayed unseen insert by ackOrder even alongside a concurrent local move", async () => {
    send(555, { id: "dm1", html: "<p>one</p>", version: 1 });
    send(556, { id: "dm2", html: "<p>two</p>", version: 1 });
    send(557, { id: "dm3", html: "<p>three</p>", version: 1 });
    const base = ids(), i1 = base.indexOf("dm1");
    const confirmedWithY = [...base.slice(0, i1), "dm2", "dm1", "dmy", "dm3", ...base.slice(i1 + 3)];
    const oldWithY = [...base.slice(0, i1), "dm1", "dmy", "dm2", "dm3", ...base.slice(i1 + 3)];
    const applyOperation = vi.mocked(gadget().applyOperation);
    applyOperation.mockClear();
    applyOperation.mockImplementationOnce(async () => ({
      status: "applied", revision: 559, title: "Doc", upserts: [], deletedIds: [], order: confirmedWithY, conflicts: [],
    }));
    editor().insertBefore(block("dm2"), block("dm1"));
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalledTimes(1));
    // Local unsent move: move dm3 before dm2 before the delayed collaborator broadcast arrives.
    editor().insertBefore(block("dm3"), block("dm2"));
    subscriber.operation({
      type: "operation", senderId: "someone", revision: 558, title: "Doc", lastModified: 0,
      upserts: [{ id: "dmy", html: "<p>inserted</p>", version: 1 }], deletedIds: [], order: oldWithY,
    });
    // Local move `[dm3, dm2, dm1]` is preserved, and `dmy` lands after its anchor `dm1` (not at the end).
    expect(ids()).toEqual([...base.slice(0, i1), "dm3", "dm2", "dm1", "dmy", ...base.slice(i1 + 3)]);
  });

  // When a save reply would exceed the RPC limit, the server responds with `resync: true` and the
  // client reconciles cleanly through subscribe() without dropping local edits.
  it("resyncs through subscribe() when applyOperation replies with resync: true", async () => {
    send(560, { id: "rs1", html: "<p>before</p>", version: 1 });
    const applyOperation = vi.mocked(gadget().applyOperation);
    applyOperation.mockClear();
    applyOperation.mockImplementationOnce(async () => ({ status: "conflict", revision: 561, conflicts: [], resync: true }));
    vi.mocked(gadget().subscribe).mockImplementationOnce(async (callbacks) => {
      subscriber = callbacks;
      const blocks = ids().map((id) => id === "rs1" ? { id, html: "<p>before remote</p>", version: 2 } : { id, html: block(id).outerHTML, version: 50 });
      return { revision: 561, title: "Doc", lastModified: 0, settings: { font: "sans", wide: false }, blocks };
    });
    block("rs1").textContent = "before local";
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(block("rs1").textContent).toContain("remote"));
    expect(block("rs1").textContent).toContain("local");
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalledTimes(2));
  });

  // Moving `b` before `a` locally, then receiving a remote event that deletes `b` and reorders
  // `[c, a]`, leaves no unsent move on the surviving blocks: adopt `[c, a]` without autosaving `[a, c]`.
  it("adopts a collaborator reorder when the only locally moved block is deleted in the same event", async () => {
    send(562, { id: "dr1", html: "<p>one</p>", version: 1 });
    send(563, { id: "dr2", html: "<p>two</p>", version: 1 });
    send(564, { id: "dr3", html: "<p>three</p>", version: 1 });
    const base = ids(), i1 = base.indexOf("dr1");
    const afterRemote = [...base.slice(0, i1), "dr3", "dr1", ...base.slice(i1 + 3)];
    const applyOperation = vi.mocked(gadget().applyOperation);
    applyOperation.mockClear();
    // Unsent local move: move dr2 before dr1 (`[dr2, dr1, dr3]`).
    editor().insertBefore(block("dr2"), block("dr1"));
    // Collaborator deletes dr2 and reorders surviving blocks to `[dr3, dr1]`.
    subscriber.operation({
      type: "operation", senderId: "someone", revision: 565, title: "Doc", lastModified: 0,
      upserts: [], deletedIds: ["dr2"], order: afterRemote,
    });
    expect(ids()).toEqual(afterRemote);
    window.dispatchEvent(new Event("pagehide"));
    await new Promise((r) => setTimeout(r, 80));
    expect(applyOperation).not.toHaveBeenCalled();
  });

  // A collaborator's live snapshot arriving while a deletion is in flight must not clear
  // unconfirmedSave: if the user undoes the delete locally and the save then finishes with a
  // sender snapshot echo + resync: true, subscribe()'s deletion receipt still keeps and resaves it.
  it("keeps and resaves an undone pending deletion across a collaborator snapshot and resync receipt", async () => {
    send(566, { id: "lu1", html: "<p>keep me</p>", version: 1 });
    const applyOperation = vi.mocked(gadget().applyOperation);
    applyOperation.mockClear();
    let release!: (reply: { status: "applied"; revision: number; conflicts: []; resync: true }) => void;
    let sent!: { senderId: string; seq: number };
    applyOperation.mockImplementationOnce((op) => {
      sent = { senderId: op.senderId!, seq: op.seq! };
      return new Promise((r) => { release = r; });
    });
    const removed = block("lu1");
    removed.remove();
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalledTimes(1));
    // Local undo restores the deleted block while the save is still in flight.
    editor().appendChild(removed);
    // Collaborator's live snapshot arrives mid-flight (must not wipe unconfirmedSave).
    const snapWithLu1 = ids().map((id) => ({ id, html: block(id).outerHTML, version: id === "lu1" ? 1 : 50 }));
    subscriber.operation({
      type: "snapshot", senderId: "someone",
      document: { revision: 567, title: "Doc", lastModified: 0, blocks: snapWithLu1 },
    });
    // Sender's own snapshot echo (without lu1) + resync: true reply + subscribe deletion receipt.
    const snapWithoutLu1 = snapWithLu1.filter((b) => b.id !== "lu1");
    vi.mocked(gadget().subscribe).mockImplementationOnce(async (callbacks) => {
      subscriber = callbacks;
      return {
        revision: 568, title: "Doc", lastModified: 0, settings: { font: "sans", wide: false },
        blocks: snapWithoutLu1, lastSave: { seq: sent.seq, versions: [], deletedIds: ["lu1"] },
      };
    });
    subscriber.operation({
      type: "snapshot", senderId: sent.senderId,
      document: { revision: 568, title: "Doc", lastModified: 0, blocks: snapWithoutLu1 },
    });
    release({ status: "applied", revision: 568, conflicts: [], resync: true });
    await vi.waitFor(() => expect(applyOperation).toHaveBeenCalledTimes(2));
    expect(block("lu1")?.textContent).toBe("keep me");
    expect(applyOperation.mock.calls[1][0].upserts).toEqual([
      { id: "lu1", html: '<p data-block-id="lu1">keep me</p>', baseVersion: 0 },
    ]);
  });

  // When a resync: true reply's subscribe() receipt confirms every edit (leaving nothing dirty),
  // cancel the armed 900 ms "Saving…" timer silently, and settle an already-visible "Saving…"
  // (such as Ctrl+S) through "Saved" and back to hidden.
  it("clears or settles the pending-save indicator after a clean resync", async () => {
    send(569, { id: "cs1", html: "<p>v1</p>", version: 1 });
    const applyOperation = vi.mocked(gadget().applyOperation);
    const subscribe = vi.mocked(gadget().subscribe);
    applyOperation.mockClear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // 1. Autosave triggers setSync("saving") (arms 900 ms timer); fast clean resync cancels it.
      let seq = 0;
      applyOperation.mockImplementationOnce(async (op) => {
        seq = op.seq!;
        return { status: "applied", revision: 570, conflicts: [], resync: true };
      });
      subscribe.mockImplementationOnce(async (callbacks) => {
        subscriber = callbacks;
        const blocks = ids().map((id) => id === "cs1"
          ? { id, html: '<p data-block-id="cs1">v2</p>', version: 2 }
          : { id, html: block(id).outerHTML, version: 50 });
        return {
          revision: 570, title: "Doc", lastModified: 0, settings: { font: "sans", wide: false },
          blocks, lastSave: { seq, versions: [["cs1", 2]] },
        };
      });
      block("cs1").textContent = "v2";
      editor().dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(1500);
      expect(applyOperation).toHaveBeenCalledTimes(1);
      expect(syncStatus().classList.contains("show")).toBe(false);

      // 2. Explicit Ctrl+S shows "Saving…" immediately; clean resync settles to "Saved" then hides.
      applyOperation.mockImplementationOnce(async (op) => {
        seq = op.seq!;
        return { status: "applied", revision: 571, conflicts: [], resync: true };
      });
      subscribe.mockImplementationOnce(async (callbacks) => {
        subscriber = callbacks;
        const blocks = ids().map((id) => id === "cs1"
          ? { id, html: '<p data-block-id="cs1">v3</p>', version: 3 }
          : { id, html: block(id).outerHTML, version: 50 });
        return {
          revision: 571, title: "Doc", lastModified: 0, settings: { font: "sans", wide: false },
          blocks, lastSave: { seq, versions: [["cs1", 3]] },
        };
      });
      block("cs1").textContent = "v3";
      editor().dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
      expect(syncStatus().textContent).toBe("Saving…");
      await vi.advanceTimersByTimeAsync(50);
      expect(syncStatus().classList.contains("show")).toBe(true);
      expect(syncStatus().classList.contains("saved")).toBe(true);
      expect(syncStatus().textContent).toBe("Saved");
      // 3. A clean resync while "Saved" is visible (wasShown=false, syncShown="saved") must
      // neither fire "Saving…" nor cancel the hide timer and freeze "Saved" indefinitely.
      applyOperation.mockImplementationOnce(async (op) => {
        seq = op.seq!;
        return { status: "applied", revision: 572, conflicts: [], resync: true };
      });
      subscribe.mockImplementationOnce(async (callbacks) => {
        subscriber = callbacks;
        const blocks = ids().map((id) => id === "cs1"
          ? { id, html: '<p data-block-id="cs1">v4</p>', version: 4 }
          : { id, html: block(id).outerHTML, version: 50 });
        return {
          revision: 572, title: "Doc", lastModified: 0, settings: { font: "sans", wide: false },
          blocks, lastSave: { seq, versions: [["cs1", 4]] },
        };
      });
      block("cs1").textContent = "v4";
      editor().dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(400);
      expect(syncStatus().classList.contains("show")).toBe(true);
      expect(syncStatus().textContent).toBe("Saved");
      await vi.advanceTimersByTimeAsync(1400);
      expect(syncStatus().classList.contains("show")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

// The washes and highlights an agent's change draws over the page.
const liveOverlays = () => document.querySelectorAll(".ag-layer .ag-wash, .ag-layer .ag-mark").length;
// One block at a time, each scanning the page (and the confirmed order) for its place, a long
// paste from a collaborator held the page for seconds: the new blocks go in at once.
describe("a long paste from a collaborator", () => {
  // An agent's change animates, measuring ranges (jsdom has neither).
  beforeAll(() => {
    Element.prototype.animate ??= () => ({ finished: Promise.resolve(), cancel() {} }) as unknown as Animation;
    Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  });
  it("puts thousands of new blocks in the server's order in one insertion, at the end or in the middle", async () => {
    // Past any save still going out from before.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const before = pageIds();
    const appendChild = vi.spyOn(editor(), "appendChild"), insertBefore = vi.spyOn(editor(), "insertBefore");
    try {
      const end = pastedBlocks("pe");
      remoteOperation(600, end, [], [...before, ...end.map((b) => b.id)]);
      expect(pageIds()).toEqual([...before, ...end.map((b) => b.id)]);
      expect(appendChild.mock.calls).toEqual([[expect.any(DocumentFragment)]]);
      expect(insertBefore).not.toHaveBeenCalled();
      appendChild.mockClear();
      const middle = pastedBlocks("pm"), third = editor().children[2];
      const order = [...before.slice(0, 2), ...middle.map((b) => b.id), ...before.slice(2), ...end.map((b) => b.id)];
      remoteOperation(601, middle, [], order);
      expect(pageIds()).toEqual(order);
      // In at the end, then moved into place: all together each time.
      expect(appendChild.mock.calls).toEqual([[expect.any(DocumentFragment)]]);
      expect(insertBefore.mock.calls).toEqual([[expect.any(DocumentFragment), third]]);
    } finally {
      appendChild.mockRestore();
      insertBefore.mockRestore();
    }
  }, 20_000);

  // Measured and animated block by block, an agent's bulk change would hold the page for seconds:
  // it goes in as a collaborator's does, while a small one still shows how it lands.
  it("puts an agent's bulk change in at once, unanimated, and still animates a small one", async () => {
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const appendChild = vi.spyOn(editor(), "appendChild");
    const measured = vi.spyOn(Element.prototype, "getBoundingClientRect"), animated = vi.spyOn(Element.prototype, "animate");
    try {
      const before = pageIds(), bulk = pastedBlocks("pa");
      agentOperation(602, bulk, [...before, ...bulk.map((b) => b.id)]);
      expect(pageIds()).toEqual([...before, ...bulk.map((b) => b.id)]);
      expect(appendChild.mock.calls).toEqual([[expect.any(DocumentFragment)]]);
      // Not a block measured one by one, nor any animated.
      expect(measured.mock.calls.length).toBeLessThan(100);
      expect(animated).not.toHaveBeenCalled();
      expect(liveOverlays()).toBe(0);
      agentOperation(603, [{ id: "pn", html: "<p>One more</p>", version: 1 }], [...pageIds(), "pn"]);
      expect(liveOverlays()).toBeGreaterThan(0);
    } finally {
      for (const spy of [visible, appendChild, measured, animated]) spy.mockRestore();
    }
  }, 20_000);
});
