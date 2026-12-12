// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { ExportHandler, Gadget, upgradeStoredDocument } from "../files/server.ts";
import type { BlockUpsert, DocumentEvent, GadgetStub, StoredDocument, SubscriberCallbacks } from "../files/lib/protocol.ts";
import * as budget from "../files/lib/budget.ts";
import { DocumentLimitError, MAX_BLOCK_CHARS, operationMessageFits, textBytes } from "../files/lib/budget.ts";
import { MAX_LAST_SAVES } from "../files/lib/storage.ts";

// The Doc's Durable Object over in-memory storage: a real instance, over a state that is only the
// storage the gadget reads and writes -- the `cloudflare:workers` stub vitest.config.ts aliases in
// accepts it, where the runtime's base would refuse a state that is not a real DurableObjectState.
// `ready` settles once the constructor's blockConcurrencyWhile (the stored-document upgrade) has.
// Its synchronous `kv` and its async methods share the keys, as SQLite-backed storage's do. `writes`
// records each key put or deleted, in order (`"put doc:meta"`), and `reads` each key `kv` read;
// `failWrite(n)` makes the n-th put from now fail (the next, by default), as a storage error would,
// before it stores anything. A transaction that fails puts back what storage held before it.
function inMemoryGadget(entries: Record<string, unknown> | Map<string, unknown> = {}) {
  const stored = entries instanceof Map ? entries : new Map<string, unknown>(Object.entries(entries));
  const writes: string[] = [];
  const reads: string[] = [];
  let putsUntilFailure = 0;
  let ready: Promise<unknown> = Promise.resolve();
  const kv = {
    get: (key: string) => {
      reads.push(key);
      return structuredClone(stored.get(key));
    },
    put: (key: string, value: unknown) => {
      if (putsUntilFailure && !--putsUntilFailure) throw new Error("storage is unavailable");
      writes.push(`put ${key}`);
      stored.set(key, structuredClone(value));
    },
    delete: (key: string) => {
      writes.push(`delete ${key}`);
      return stored.delete(key);
    },
    list: ({ prefix = "" }: { prefix?: string } = {}) =>
      [...stored.keys()].filter((k) => k.startsWith(prefix)).toSorted().map((k): [string, unknown] => [k, structuredClone(stored.get(k))]),
  };
  const storage = {
    kv,
    get: async (key: string) => structuredClone(stored.get(key)),
    put: async (key: string, value: unknown) => kv.put(key, value),
    delete: async (key: string) => kv.delete(key),
    transactionSync: <T>(fn: () => T): T => {
      const before = new Map(stored);
      try {
        return fn();
      } catch (error) {
        stored.clear();
        for (const [k, v] of before) stored.set(k, v);
        throw error;
      }
    },
  };
  const state = { storage, blockConcurrencyWhile: (fn: () => Promise<unknown>) => (ready = fn()) } as unknown as DurableObjectState;
  return { gadget: new Gadget(state, {}), stored, ready, writes, reads, failWrite: (nth = 1) => { putsUntilFailure = nth; } };
}

// A subscriber as the RPC layer delivers it: the client's callbacks plus the stub's own methods.
function subscriber() {
  const events: DocumentEvent[] = [];
  const callbacks: SubscriberCallbacks & { dup(): unknown; onRpcBroken(): void; [Symbol.dispose](): void } = {
    operation: (event) => { events.push(event); },
    presence: () => {},
    dup() { return this; },
    onRpcBroken: () => {},
    [Symbol.dispose]: () => {},
  };
  return { callbacks, events };
}

// The document as the v3 layout holds it: `doc:meta`, its order chunks, and each block's record and
// chunks.
function stored(map: Map<string, unknown>): StoredDocument {
  const { v, order, orderChunks, legacyHash, ...meta } = map.get("doc:meta") as { v: number; order?: string[]; orderChunks?: number; legacyHash: string | null; revision: number; title: string; lastModified: number };
  expect(v).toBe(3);
  expect(legacyHash === null || /^[0-9a-f]{64}$/.test(legacyHash)).toBe(true);
  const ids = orderChunks ? Array.from({ length: orderChunks }, (_, n) => map.get(`doc:order~${n}`) as string[]).flat() : order!;
  const blocks = ids.map((id) => {
    const { html, chunks, ...block } = map.get(`b:${id}`) as { id: string; html: string; version: number; chunks?: number };
    return { ...block, html: chunks ? Array.from({ length: chunks }, (_, i) => map.get(`b:${id}~${i}`) as string).join("") : html };
  });
  return { ...meta, blocks };
}
const init = { blocks: [{ id: "a", html: "<p>one</p>" }, { id: "b", html: "<p>two</p>" }], title: "Doc", senderId: "c1" };
// A paragraph block's HTML, `chars` characters long.
const paragraphOfLength = (chars: number) => `<p>${"x".repeat(chars - 7)}</p>`;

describe("editor protocol", () => {
  it("initializes once, and lets seed content replace only the blank bootstrap", async () => {
    const { gadget } = inMemoryGadget();
    const blank = await gadget.initializeBlocks({ blocks: [], title: "", senderId: "c1" });
    expect(blank).toMatchObject({ revision: 1, title: "Untitled document", blocks: [] });

    const seeded = await gadget.initializeBlocks(init);
    expect(seeded).toMatchObject({ revision: 2, title: "Doc", blocks: [{ id: "a", version: 1 }, { id: "b", version: 1 }] });

    const again = await gadget.initializeBlocks({ blocks: [{ id: "z", html: "<p>late</p>" }], title: "Other", senderId: "c2" });
    expect(again).toEqual(seeded);
  });

  it("applies a versioned edit, broadcasts it, and reports a stale or missing block as a conflict", async () => {
    const { gadget } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    const { callbacks, events } = subscriber();
    const snapshot = await gadget.subscribe(callbacks);
    expect(snapshot).toMatchObject({ revision: 1, settings: { font: "sans", wide: false } });

    const applied = await gadget.applyOperation({ senderId: "c1", upserts: [{ id: "a", html: "<p>ONE</p>", baseVersion: 1 }], order: ["a", "b"] });
    expect(applied).toMatchObject({ status: "applied", revision: 2, upserts: [{ id: "a", html: "<p>ONE</p>", version: 2 }], conflicts: [] });
    expect(events).toEqual([expect.objectContaining({ type: "operation", senderId: "c1", revision: 2, order: ["a", "b"] })]);

    const conflict = await gadget.applyOperation({
      senderId: "c2",
      upserts: [{ id: "a", html: "<p>stale</p>", baseVersion: 1 }, { id: "ghost", html: "<p>g</p>", baseVersion: 4 }],
    });
    // With the document's order: the client confirms it, rather than the order it sent.
    expect(conflict).toEqual({
      status: "conflict",
      revision: 2,
      conflicts: [{ id: "a", html: "<p>ONE</p>", version: 2 }, { id: "ghost", html: null, version: 0, missing: true }],
      order: ["a", "b"],
    });
  });

  // The reply is how a client learns which version its draft rests on, so even an upsert whose
  // HTML matches what is stored takes a new version.
  it("versions every accepted upsert, changed or not", async () => {
    const { gadget } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    const result = await gadget.applyOperation({ senderId: "c1", upserts: [{ id: "a", html: "<p>one</p>", baseVersion: 1 }] });
    expect(result).toMatchObject({ status: "applied", upserts: [{ id: "a", version: 2 }] });
  });

  // ⌘Z after deleting a block re-creates its id. A page that missed the deletion still holds the
  // old block's version; its edit of that must be stale, not saved over the re-created block.
  it("rejects an edit of a deleted block's old version once its id is re-created", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    await gadget.applyOperation({ senderId: "p", upserts: [{ id: "a", html: "<p>one!</p>", baseVersion: 1 }] });
    await gadget.applyOperation({ senderId: "p", deletes: [{ id: "a", baseVersion: 2 }], order: ["b"] });
    const recreated = await gadget.applyOperation({ senderId: "p", upserts: [{ id: "a", html: "<p>one!</p>", baseVersion: 0 }], order: ["a", "b"] });
    await gadget.applyOperation({ senderId: "p", upserts: [{ id: "a", html: "<p>one! P</p>", baseVersion: recreated.upserts![0].version }] });
    // The page that saw version 2 before the deletion saves its edit of it.
    const offline = await gadget.applyOperation({ senderId: "q", upserts: [{ id: "a", html: "<p>one! Q</p>", baseVersion: 2 }] });
    expect(offline).toMatchObject({ status: "conflict", conflicts: [{ id: "a", html: "<p>one! P</p>" }] });
    expect(stored(map).blocks[0]).toMatchObject({ id: "a", html: "<p>one! P</p>" });
  });

  // A block another collaborator added a moment ago keeps its place after the block it followed,
  // rather than falling to the end of the order the sender asked for.
  it("keeps blocks the sender didn't know about where they were", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    await gadget.applyOperation({ senderId: "c2", upserts: [{ id: "n", html: "<p>new</p>", baseVersion: 0 }], order: ["a", "n", "b"] });
    await gadget.applyOperation({ senderId: "c1", order: ["b", "a"] });
    expect(stored(map).blocks.map((block) => block.id)).toEqual(["b", "a", "n"]);
  });

  it("puts blocks the sender didn't know about after the block they followed, however it reordered the rest", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    const added = ["m0", "m1", "m2", "m3", "m4"].map((id) => ({ id, html: `<p>${id}</p>`, baseVersion: 0 }));
    await gadget.applyOperation({ senderId: "c2", upserts: added, order: ["m0", "m1", "a", "m2", "m3", "b", "m4"] });
    // The sender knew `a` and `b` alone, and adds `z` without placing it.
    await gadget.applyOperation({ senderId: "c1", upserts: [{ id: "a", html: "<p>A</p>", baseVersion: 1 }, { id: "z", html: "<p>z</p>", baseVersion: 0 }], order: ["b", "a"] });
    expect(stored(map).blocks.map((block) => block.id)).toEqual(["m0", "m1", "b", "m4", "a", "m2", "m3", "z"]);
  });

  it("keeps tens of thousands of blocks the sender didn't know about in their place", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    const ids = ["b0", ...Array.from({ length: 25_000 }, (_, i) => `n${i}`)];
    await gadget.initializeBlocks({ blocks: ids.map((id) => ({ id, html: `<p>${id}</p>` })), title: "Doc", senderId: "agent" });
    expect(await gadget.applyOperation({ senderId: "c1", upserts: [{ id: "b0", html: "<p>B</p>", baseVersion: 1 }], order: ["b0"] })).toMatchObject({ status: "applied", order: ids });
    expect(stored(map).blocks.map((block) => block.id)).toEqual(ids);
  }, 20_000);

  // The editor scrubs a block on display; what is stored is scrubbed too, for the exports.
  it("stores block HTML without unsafe markup, from every writer", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    const unsafe = '<p onclick="x()" id="i">a<script>bad()</script><img src="data:image/png;base64,AA" onerror="y()"></p>';
    const clean = '<p>a<img src="data:image/png;base64,AA"></p>';
    await gadget.initializeBlocks({ blocks: [{ id: "a", html: unsafe }], title: "Doc", senderId: "c1" });
    expect(stored(map).blocks[0].html).toBe(clean);
    const applied = await gadget.applyOperation({ senderId: "c1", upserts: [{ id: "b", html: '<p><a href="javascript:x()">l</a></p>', baseVersion: 0 }], order: ["a", "b"] });
    expect(applied).toMatchObject({ upserts: [{ id: "b", html: "<p><a>l</a></p>", version: 2 }] });
    await gadget.setDocument({ blocks: [{ id: "a", html: unsafe }], title: "Doc", senderId: "c1" });
    expect(stored(map).blocks).toEqual([{ id: "a", html: clean, version: 2 }]);
  });

  // An editor shows a block's first element only: what it can't show isn't stored for the exports and agents.
  it("stores a block as one element, as an editor shows it", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    await gadget.initializeBlocks({ blocks: [{ id: "a", html: "<p>A</p>" }], title: "Doc", senderId: "c1" });
    const save = (html: string, baseVersion: number) => gadget.applyOperation({ senderId: "c1", upserts: [{ id: "a", html, baseVersion }], order: ["a"] });
    await save("<p>shown</p><p>hidden</p>", 1);
    expect(stored(map).blocks[0].html).toBe("<p>shown</p>");
    await save("<b>both</b> <i>shown</i>", 2);
    expect(stored(map).blocks[0].html).toBe("<p><b>both</b> <i>shown</i></p>");
    await save("loose<p>hidden</p>", 3);
    expect(stored(map).blocks[0].html).toBe("<p>loose</p>");
    expect(await gadget.getMarkdown()).toBe("loose\n");
  });

  // Cut exactly, so an id cut mid-emoji is not taken for its 99-character prefix.
  it("keeps a long id cut mid-character apart from the id it begins with", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    const short = "a".repeat(99), cut = short + "\uD83D";
    const document = await gadget.initializeBlocks({ blocks: [{ id: short, html: "<p>short</p>" }, { id: short + "😀", html: "<p>cut</p>" }], title: "Doc", senderId: "c1" });
    expect(document.blocks.map((b) => b.id)).toEqual([short, cut]);
    expect(await gadget.applyOperation({ senderId: "c1", upserts: [{ id: cut, html: "<p>edited</p>", baseVersion: 1 }] })).toMatchObject({ status: "applied", conflicts: [] });
    const restarted = inMemoryGadget(map);
    await restarted.ready;
    expect((await restarted.gadget.getDocument()).blocks).toEqual([{ id: short, html: "<p>short</p>", version: 1 }, { id: cut, html: "<p>edited</p>", version: 2 }]);
  });

  it("changes the title, capped, and reports an operation that changes nothing as unchanged", async () => {
    const { gadget } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    const titled = await gadget.applyOperation({ senderId: "c1", title: "x".repeat(600) });
    expect(titled.title).toHaveLength(500);
    expect(await gadget.applyOperation({ senderId: "c1", order: ["a", "b"] })).toEqual({ status: "unchanged", revision: 2, conflicts: [], order: ["a", "b"] });
  });

  // Dropped, a block too large to store would look unsaved to its editor, which would send it
  // forever: it is refused, the editor told so.
  it("refuses a block too large to store, rather than dropping it", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    const before = new Map(map);
    const huge = { id: "a", html: `<p>${"x".repeat(1e7)}</p>`, baseVersion: 1 };
    expect(await gadget.applyOperation({ senderId: "c1", upserts: [huge] }))
      .toEqual({ status: "rejected", revision: 1, order: ["a", "b"], conflicts: [], reason: expect.stringMatching(/10M/) });
    expect(map).toEqual(before);
  }, 20_000);

  // The limit is every writer's: the block API throws, before anything is stored or told.
  it("refuses a block too large to store from the block API, and lets one stored so shrink or stay", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    const before = new Map(map);
    const { callbacks, events } = subscriber();
    await gadget.subscribe(callbacks);
    const huge = "x".repeat(1e7 + 1);
    await expect(gadget.insertBlocks({ blocks: [huge] })).rejects.toThrow(DocumentLimitError);
    await expect(gadget.updateBlock({ id: "b", text: huge })).rejects.toThrow(/10M/);
    expect(map).toEqual(before);
    expect(events).toEqual([]);

    // One stored before the limit: other blocks can be edited around it, and it can shrink, in
    // stages from the editor, but not grow.
    const earlier = inMemoryGadget({
      "doc:meta": { v: 3, revision: 1, title: "Doc", order: ["big", "b"], lastModified: 1 },
      "b:big": { id: "big", version: 1, html: paragraphOfLength(10_000_020) },
      "b:b": { id: "b", version: 1, html: "<p>two</p>" },
    });
    await earlier.ready;
    expect(await earlier.gadget.updateBlock({ id: "b", text: "Two" })).toMatchObject({ status: "applied", revision: 2 });
    expect(await earlier.gadget.applyOperation({ senderId: "c1", upserts: [{ id: "big", html: paragraphOfLength(10_000_010), baseVersion: 1 }] }))
      .toMatchObject({ status: "applied", revision: 3 });
    const [big] = stored(earlier.stored).blocks;
    expect(big.html).toHaveLength(10_000_010);
    expect(await earlier.gadget.applyOperation({ senderId: "c1", upserts: [{ id: "big", html: paragraphOfLength(10_000_015), baseVersion: big.version }] }))
      .toMatchObject({ status: "rejected", revision: 3, reason: expect.stringMatching(/10M/) });
    expect(stored(earlier.stored).blocks[0].html).toHaveLength(10_000_010);
    expect(await earlier.gadget.updateBlock({ id: "big", text: "small" })).toMatchObject({ status: "applied", revision: 4 });
  }, 20_000);

  it("refuses an operation on a document that was never initialized", async () => {
    const { gadget } = inMemoryGadget();
    await expect(gadget.applyOperation({ senderId: "c1" })).rejects.toThrow("Document must be initialized first.");
  });

  it("replaces the whole document with setDocument, dropping duplicate and empty ids", async () => {
    const { gadget } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    const document = await gadget.setDocument({
      blocks: [{ id: "a", html: "<p>A</p>" }, { id: "a", html: "<p>dup</p>" }, { id: "", html: "<p>x</p>" }, { id: "c", html: "<p>C</p>" }],
      title: "",
      senderId: "agent",
    });
    // A block new to the document starts at the revision that adds it.
    expect(document).toMatchObject({ revision: 2, title: "Untitled document", blocks: [{ id: "a", html: "<p>A</p>", version: 2 }, { id: "c", version: 2 }] });
  });

  it("caps the title of a whole document, and ignores deletions that are not a list", async () => {
    const { gadget } = inMemoryGadget();
    expect((await gadget.initializeBlocks({ ...init, title: "x".repeat(600) })).title).toHaveLength(500);
    expect((await gadget.setDocument({ ...init, title: "y".repeat(600) })).title).toHaveLength(500);
    const deletes = "a" as unknown as [];
    expect(await gadget.applyOperation({ senderId: "c1", deletes, order: ["a", "b"] })).toMatchObject({ status: "unchanged" });
  });

  it("keeps shared settings clean, counting their changes, an invalid field keeping the stored value, and tells the other editors", async () => {
    const { gadget } = inMemoryGadget();
    const { callbacks, events } = subscriber();
    await gadget.subscribe(callbacks);
    expect(await gadget.setSettings({ font: "serif", senderId: "c1" })).toEqual({ font: "serif", wide: false, revision: 1 });
    expect(await gadget.setSettings({ font: "comic" as "sans", wide: true })).toEqual({ font: "serif", wide: true, revision: 2 });
    expect(events).toEqual([
      { type: "settings", senderId: "c1", settings: { font: "serif", wide: false, revision: 1 } },
      { type: "settings", senderId: undefined, settings: { font: "serif", wide: true, revision: 2 } },
    ]);
    expect(await gadget.getSettings()).toEqual({ font: "serif", wide: true, revision: 2 });
  });

  // An editor whose reply was lost learns on reconnect which of its blocks the save wrote.
  it("tells a subscribing editor its own last applied save: the blocks it wrote and their versions", async () => {
    const { gadget } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    const save = (senderId: string, seq: number | undefined, upserts: BlockUpsert[]) => gadget.applyOperation({ senderId, seq, upserts, order: ["a", "b", "c"] });
    await save("c1", 1, [{ id: "a", html: "<p>A</p>", baseVersion: 1 }]);
    // The stale edit of b is not written; c is created at the revision the save makes.
    await save("c1", 2, [{ id: "a", html: "<p>A2</p>", baseVersion: 2 }, { id: "b", html: "<p>B</p>", baseVersion: 0 }, { id: "c", html: "<p>C</p>", baseVersion: 0 }]);
    await save("agent", undefined, [{ id: "a", html: "<p>agent</p>", baseVersion: 3 }]);
    await save("c2", 1, [{ id: "b", html: "<p>other</p>", baseVersion: 1 }]);
    const lastSave = async (client?: unknown) => (await gadget.subscribe(subscriber().callbacks, client)).lastSave;
    expect(await lastSave({ clientId: "c1" })).toEqual({ seq: 2, versions: [["a", 3], ["c", 3]] });
    expect(await lastSave({ clientId: "c2" })).toEqual({ seq: 1, versions: [["b", 2]] });
    expect(await lastSave({ clientId: "c3" })).toBeUndefined();
    expect(await lastSave()).toBeUndefined();
    // The blocks a save deleted are told too.
    await gadget.applyOperation({ senderId: "c2", seq: 2, deletes: [{ id: "c", baseVersion: 3 }], order: ["a", "b"] });
    expect(await lastSave({ clientId: "c2" })).toEqual({ seq: 2, versions: [], deletedIds: ["c"] });
  });

  // No presence (README); an editor from before that keeps calling it and must not fail.
  it("accepts and drops presence from older editors", async () => {
    const { gadget } = inMemoryGadget();
    await expect(gadget.updatePresence()).resolves.toBeUndefined();
    await expect(gadget.leavePresence()).resolves.toBeUndefined();
  });

  // One with content is converted as the object starts (see "documents from earlier editors").
  it("serves an empty document from before blocks as legacy content", async () => {
    const { gadget, ready } = inMemoryGadget({ title: "Old", lastModified: 5 });
    await ready;
    expect(await gadget.getDocument()).toEqual({ revision: 0, title: "Old", blocks: null, legacyContent: "", lastModified: 5 });
  });
});

describe("block API", () => {
  async function withMarkdown(markdown: string) {
    const memory = inMemoryGadget();
    await memory.gadget.setMarkdown({ markdown });
    const { blocks } = await memory.gadget.listBlocks();
    return { ...memory, blocks };
  }

  it("lists blocks with their type and Markdown, and gets them with their HTML", async () => {
    const { gadget, blocks } = await withMarkdown("# Plan\n\n- [ ] Ship it\n\nBody *text*");
    expect(blocks.map(({ type, markdown, version }) => ({ type, markdown, version }))).toEqual([
      { type: "h1", markdown: "# Plan", version: 1 },
      { type: "todo", markdown: "- [ ] Ship it", version: 1 },
      { type: "p", markdown: "Body *text*", version: 1 },
    ]);
    const [got] = await gadget.getBlocks({ ids: [blocks[2].id] });
    expect(got).toMatchObject({ id: blocks[2].id, html: "<p>Body <i>text</i></p>" });
    // One id on its own, as deleteBlocks and moveBlocks take it, is that block, not every block.
    expect(await gadget.getBlocks({ ids: blocks[2].id })).toEqual([got]);
    expect(await gadget.getMarkdown()).toBe("# Plan\n\n- [ ] Ship it\n\nBody *text*\n");
  });

  // A brand-new document is one empty line, which inserted content fills rather than follows.
  it("fills a new document's empty line, and inserts after, before or at an index", async () => {
    const { gadget } = inMemoryGadget();
    await gadget.initializeBlocks({ blocks: [{ id: "e", html: "<p><br></p>" }], title: "", senderId: "c1" });
    const { ids: [first] } = await gadget.insertBlocks({ markdown: "First" });
    const { ids: [last] } = await gadget.insertBlocks({ blocks: [{ type: "h2", text: "Last" }] });
    const { ids: [middle] } = await gadget.insertBlocks({ blocks: ["Middle"], afterId: first });
    const { ids: [top] } = await gadget.insertBlocks({ blocks: ["Top"], index: 0 });
    const { blocks } = await gadget.listBlocks();
    expect(blocks.map((block) => block.id)).toEqual([top, first, middle, last]);
    await expect(gadget.insertBlocks({})).rejects.toThrow("Nothing to insert: pass blocks or markdown.");
  });

  it("treats a null position like an absent one when filling a new document's empty line", async () => {
    const { gadget } = inMemoryGadget();
    await gadget.initializeBlocks({ blocks: [{ id: "e", html: "<p><br></p>" }], title: "", senderId: "c1" });
    await gadget.insertBlocks({ markdown: "Only", afterId: null, index: null });
    expect((await gadget.listBlocks()).blocks.map((block) => block.markdown)).toEqual(["Only"]);
  });

  it("updates a block's text keeping its type, or turns it into another type keeping its text", async () => {
    const { gadget, blocks } = await withMarkdown("## Heading\n\n- a\n- b");
    await gadget.updateBlock({ id: blocks[0].id, text: "Renamed" });
    await gadget.updateBlock({ id: blocks[1].id, type: "todo" });
    const html = (await gadget.getBlocks()).map((block) => block.html);
    expect(html).toEqual(["<h2>Renamed</h2>", '<ul class="checklist"><li>a</li><li>b</li></ul>']);
    await expect(gadget.updateBlock({ id: blocks[0].id })).rejects.toThrow("Nothing to update");
    await expect(gadget.updateBlock({ id: "nope", text: "x" })).rejects.toThrow("Unknown block id: nope");
  });

  it("keeps a list or code block's type and content when updated with inline html", async () => {
    const { gadget, blocks } = await withMarkdown("- a\n\n```\nx\n```");
    await gadget.updateBlock({ id: blocks[0].id, html: "new <b>item</b>" });
    await gadget.updateBlock({ id: blocks[1].id, html: "a &lt; b<br>c" });
    expect((await gadget.getBlocks()).map((block) => block.html)).toEqual(["<ul><li>new <b>item</b></li></ul>", "<pre>a &lt; b\nc</pre>"]);
  });

  it("puts extra Markdown blocks of an update right after the block", async () => {
    const { gadget, blocks } = await withMarkdown("one\n\ntwo");
    const result = await gadget.updateBlock({ id: blocks[0].id, markdown: "# A\n\nB" });
    expect(result.ids).toHaveLength(2);
    expect(await gadget.getMarkdown()).toBe("# A\n\nB\n\ntwo\n");
  });

  it("checks a to-do item", async () => {
    const { gadget, blocks } = await withMarkdown("- [ ] a\n- [ ] b");
    await gadget.setChecked({ id: blocks[0].id, item: 1 });
    expect(await gadget.getMarkdown()).toBe("- [ ] a\n- [x] b\n");
  });

  it("deletes blocks, leaving one empty line rather than nothing", async () => {
    const { gadget, blocks } = await withMarkdown("one\n\ntwo");
    await gadget.deleteBlocks({ ids: blocks[0].id });
    expect((await gadget.listBlocks()).blocks.map((block) => block.markdown)).toEqual(["two"]);
    await gadget.deleteBlocks({ ids: [blocks[1].id] });
    expect((await gadget.getBlocks()).map((block) => block.html)).toEqual(["<p><br></p>"]);
    await expect(gadget.deleteBlocks({})).rejects.toThrow("Pass ids");
  });

  it("moves blocks in their relative order", async () => {
    const { gadget, blocks } = await withMarkdown("a\n\nb\n\nc");
    await gadget.moveBlocks({ ids: [blocks[2].id, blocks[0].id], afterId: blocks[1].id });
    expect(await gadget.getMarkdown()).toBe("b\n\na\n\nc\n");
    await expect(gadget.moveBlocks({ ids: [blocks[0].id], afterId: blocks[0].id })).rejects.toThrow("next to itself");
  });

  // Open editors see just what changed: unchanged blocks keep their ids and versions.
  // The editor saves each block with its root's data-block-id; HTML from Markdown has none.
  it("keeps editor-saved blocks that setMarkdown leaves unchanged", async () => {
    const { gadget } = inMemoryGadget();
    await gadget.initializeBlocks({ blocks: [{ id: "a", html: '<p data-block-id="a">One</p>' }, { id: "b", html: '<p data-block-id="b">Two</p>' }], title: "Doc", senderId: "c1" });
    await gadget.setMarkdown({ markdown: "New\n\nOne\n\nTwo", replace: true });
    const { blocks } = await gadget.listBlocks();
    expect(blocks.map((b) => b.markdown!.trim())).toEqual(["New", "One", "Two"]);
    expect(blocks.slice(1).map((b) => [b.id, b.version])).toEqual([["a", 1], ["b", 1]]);
  });

  it("takes the editor-saved document's own Markdown back without replace", async () => {
    const { gadget } = inMemoryGadget();
    await gadget.initializeBlocks({ blocks: [{ id: "a", html: '<p data-block-id="a">One</p>' }], title: "Doc", senderId: "c1" });
    expect(await gadget.setMarkdown({ markdown: "One" })).toMatchObject({ status: "unchanged" });
  });

  it("replaces the document with setMarkdown, keeping unchanged blocks", async () => {
    const { gadget, blocks } = await withMarkdown("a\n\nb\n\nc");
    const result = await gadget.setMarkdown({ markdown: "a\n\nB\n\nc", replace: true });
    const after = (await gadget.listBlocks()).blocks;
    expect(after.map((block) => [block.id, block.version])).toEqual([[blocks[0].id, 1], [blocks[1].id, 2], [blocks[2].id, 1]]);
    expect(result).toMatchObject({ status: "applied", ids: after.map((block) => block.id) });
    expect(await gadget.setMarkdown({ markdown: "a\n\nB\n\nc" })).toMatchObject({ status: "unchanged" });
  });

  // The Markdown the block API reads out, handed back as it is, changes nothing: setMarkdown doesn't refuse it.
  it("takes back its own Markdown as no change", async () => {
    const htmls = ["<blockquote>x<br>y</blockquote>", "<p>a<br><br>b</p>", "<table><tbody><tr><td>1</td><td>2</td></tr></tbody></table>", "<pre>a\n\n\nb  </pre>", '<ol start="3"><li>c</li></ol>'];
    const { gadget, ready } = inMemoryGadget({ "document:v2": { revision: 1, title: "", lastModified: 0, blocks: htmls.map((html, i) => ({ id: "b" + i, html, version: 1 })) } });
    await ready;
    expect(await gadget.setMarkdown({ markdown: await gadget.getMarkdown() })).toMatchObject({ status: "unchanged" });
    for (const { id, markdown } of (await gadget.listBlocks()).blocks) expect(await gadget.updateBlock({ id, markdown })).toMatchObject({ status: "unchanged" });
  });

  // No editor can undo an agent's edit, so one call must not silently replace a document's content.
  it("refuses to replace a document that has content unless asked to", async () => {
    const { gadget } = await withMarkdown("keep\n\nthis");
    await expect(gadget.setMarkdown({ markdown: "# replaced" })).rejects.toThrow(/replace: true/);
    expect((await gadget.listBlocks()).blocks.map((block) => block.markdown)).toEqual(["keep", "this"]);
    await gadget.setMarkdown({ markdown: "# replaced", replace: true });
    expect((await gadget.listBlocks()).blocks.map((block) => block.markdown)).toEqual(["# replaced"]);
  });

  // Clearing a document in the editor leaves one empty line, saved with its block id.
  it("fills a document cleared in the editor", async () => {
    const cleared = () => inMemoryGadget({ "document:v2": { revision: 5, title: "", lastModified: 0, blocks: [{ id: "e", html: '<p data-block-id="e"><br></p>', version: 3 }] } });
    const filled = cleared();
    await filled.ready;
    await filled.gadget.setMarkdown({ markdown: "# New document" });
    expect((await filled.gadget.listBlocks()).blocks.map((block) => block.markdown)).toEqual(["# New document"]);
    const inserted = cleared();
    await inserted.ready;
    await inserted.gadget.insertBlocks({ markdown: "First" });
    expect((await inserted.gadget.listBlocks()).blocks.map((block) => block.markdown)).toEqual(["First"]);
  });

  // An agent edits a block by changing the Markdown listBlocks gave it; what it didn't change stays.
  it("keeps an inline image and spelled-out emphasis when a listed block comes back edited", async () => {
    const src = "data:image/png;base64," + "A".repeat(4096);
    const { gadget, ready } = inMemoryGadget({ "document:v2": { revision: 1, title: "", lastModified: 0, blocks: [
      { id: "a", html: `<p>Before<img class="doc-image" src="${src}" alt="Shot [1]">after</p>`, version: 1 },
      { id: "b", html: "<p>a<b>b</b>c text</p>", version: 1 },
    ] } });
    await ready;
    const { blocks } = await gadget.listBlocks();
    expect(blocks[1].markdown).toBe("a<strong>b</strong>c text");
    for (const block of blocks) await gadget.updateBlock({ id: block.id, markdown: block.markdown!.replace("Before", "Earlier").replace("text", "edited") });
    const [image, bold] = await gadget.getBlocks();
    expect(image.html).toBe(`<p>Earlier<img class="doc-image" src="${src}" alt="Shot [1]">after</p>`);
    expect(bold.html).toBe("<p>a<b>b</b>c edited</p>");
  });

  // A screenshot's data: URI would cost an agent tens of thousands of tokens per read.
  it("abbreviates long data: images in its reads, and keeps the image when the reference comes back", async () => {
    const src = "data:image/png;base64," + "A".repeat(4096);
    const { gadget, blocks } = await withMarkdown(`intro\n\n![Shot](${src})\n\n![Tiny](data:image/gif;base64,R0lGOD)`);
    const [, image, tiny] = blocks;
    expect(image.markdown).toMatch(/^!\[Shot\]\(data:image\/png;… 3 KB #[0-9a-f]{8}\)$/);
    expect(tiny.markdown).toBe("![Tiny](data:image/gif;base64,R0lGOD)");
    expect(await gadget.getMarkdown()).toBe(`intro\n\n${image.markdown}\n\n${tiny.markdown}\n`);
    expect((await gadget.getBlocks({ ids: [image.id] }))[0].html).toContain(src);

    // Everything listBlocks gave back, edited around the image: the image itself is unchanged.
    const markdown = (await gadget.listBlocks()).blocks.map((block) => block.markdown).join("\n\n").replace("intro", "Intro");
    await gadget.setMarkdown({ markdown, replace: true });
    expect((await gadget.listBlocks()).blocks.map((block) => [block.id, block.version])).toEqual([[blocks[0].id, 2], [image.id, 1], [tiny.id, 1]]);
    await gadget.updateBlock({ id: image.id, src: image.markdown!.slice("![Shot](".length, -1), alt: "Screenshot" });
    expect((await gadget.getBlocks({ ids: [image.id] }))[0].html).toContain(src);
    const copy = await gadget.insertBlocks({ markdown: image.markdown });
    expect((await gadget.getBlocks({ ids: copy.ids }))[0].html).toContain(src);

    // A reference to an image the document no longer holds is refused, not stored as the image.
    await gadget.deleteBlocks({ ids: [image.id, ...copy.ids] });
    await expect(gadget.insertBlocks({ markdown: image.markdown })).rejects.toThrow("no longer in the document");
    const { ids: [exported] } = await gadget.insertBlocks({ blocks: [{ type: "image", src }] });
    expect(exported).toBeTruthy();
    const handler = new ExportHandler({} as ExecutionContext, {});
    expect(await new Response(await handler.export(gadget as unknown as GadgetStub, "markdown")).text()).toContain(src);
  });

  it("broadcasts its edits to open editors as the agent's", async () => {
    const { gadget, blocks } = await withMarkdown("a");
    const { callbacks, events } = subscriber();
    await gadget.subscribe(callbacks);
    await gadget.updateBlock({ id: blocks[0].id, text: "b" });
    expect(events).toEqual([expect.objectContaining({
      type: "operation", senderId: "agent", upserts: [{ id: blocks[0].id, html: "<p>b</p>", version: 2 }], deletedIds: [], order: [blocks[0].id],
    })]);
  });

  // A document from before blocks is converted by the block API itself when no editor has yet
  // (the object's start does it first, so here it finds it done), and its unsafe markup does not
  // survive the conversion.
  it("converts a legacy document on first use", async () => {
    const { gadget, stored: map } = inMemoryGadget({ content: "<h1>Old</h1>loose<script>bad()</script><ul><li>x</li></ul>", title: "Old" });
    const { blocks } = await gadget.listBlocks();
    expect(blocks.map((block) => block.markdown)).toEqual(["# Old", "loose", "- x"]);
    expect(stored(map)).toMatchObject({ revision: 1, title: "Old" });
    expect(map.get("content")).toContain("<h1>Old</h1>");
  });

  // An empty legacy document is left alone until an edit changes it; that edit is a snapshot.
  it("stores an empty legacy document only once it is edited", async () => {
    const { gadget, stored: map } = inMemoryGadget({ title: "Empty" });
    expect(await gadget.listBlocks()).toEqual({ revision: 0, blocks: [] });
    expect(map.has("doc:meta")).toBe(false);
    const { callbacks, events } = subscriber();
    await gadget.subscribe(callbacks);
    await gadget.insertBlocks({ markdown: "hi" });
    expect(stored(map)).toMatchObject({ revision: 1, title: "Empty" });
    expect(events).toEqual([expect.objectContaining({ type: "snapshot", senderId: "agent" })]);
  });

  // Each block an argument of one call, a document this long overflows the call stack.
  it("deletes and moves blocks in a document of 130k of them", async () => {
    const ids = Array.from({ length: 130_001 }, (_, i) => `p${i}`);
    const entries: Record<string, unknown> = { "doc:meta": { v: 3, revision: 1, title: "Doc", order: ids, lastModified: 1, legacyHash: null } };
    for (const id of ids) entries[`b:${id}`] = { id, version: 1, html: `<p>${id}</p>` };
    const { gadget, stored: map, ready } = inMemoryGadget(entries);
    await ready;
    expect(await gadget.deleteBlocks({ ids: "p0" })).toMatchObject({ status: "applied", revision: 2 });
    expect(await gadget.moveBlocks({ ids: "p2", index: 0 })).toEqual({ status: "applied", revision: 3, ids: ["p2"] });
    const order = stored(map).blocks.map((b) => b.id);
    expect(order).toHaveLength(130_000);
    expect(order.slice(0, 3)).toEqual(["p2", "p1", "p3"]);
    expect(order.at(-1)).toBe("p130000");
  }, 20_000);

  // A reply is one RPC message: past 24 MiB it is refused, asking for pages, which read it all.
  it("reads a document too large for one reply in pages", async () => {
    const { gadget } = inMemoryGadget();
    // 18 MB stored; with its Markdown beside it, 36 MB to read.
    await gadget.initializeBlocks({ blocks: ["p0", "p1", "p2"].map((id) => ({ id, html: paragraphOfLength(6e6) })), title: "Doc", senderId: "c1" });
    const whole = gadget.getBlocks();
    await expect(whole).rejects.toThrow(DocumentLimitError);
    await expect(whole).rejects.toThrow(/^The requested blocks exceed 24 MiB.*offset, limit/);
    const pages = await Promise.all([0, 1, 2, 3].map((offset) => gadget.getBlocks({ offset, limit: 1 })));
    expect(pages.map((page) => page.map((b) => [b.id, b.html?.length, b.markdown?.length]))).toEqual([
      [["p0", 6e6, 6e6 - 7]], [["p1", 6e6, 6e6 - 7]], [["p2", 6e6, 6e6 - 7]], [],
    ]);
    expect((await gadget.getBlocks({ ids: ["p0"] })).map((b) => b.id)).toEqual(["p0"]);
    // Without their Markdown, all three fit.
    expect((await gadget.getBlocks({ markdown: false })).map((b) => [b.id, b.markdown])).toEqual([["p0", undefined], ["p1", undefined], ["p2", undefined]]);
    expect((await gadget.listBlocks({ offset: 1, limit: 1 })).blocks.map((b) => [b.id, b.html])).toEqual([["p1", undefined]]);
    await expect(gadget.listBlocks({ offset: -1 })).rejects.toThrow("offset must be a non-negative number");
    await expect(gadget.listBlocks({ offset: 0, limit: Number.NaN })).rejects.toThrow("limit must be a non-negative number");
    await expect(gadget.getBlocks({ limit: "many" })).rejects.toThrow("limit must be a non-negative number");
  }, 20_000);

  // A block within 24 MiB as HTML and as Markdown, but not as both: no page holds it, but its HTML
  // alone is read.
  it("reads a block too large for one reply with its Markdown as its HTML alone", async () => {
    const { gadget } = inMemoryGadget();
    // The dash makes the text wide, two bytes a character: 17 MB of HTML, and as much Markdown.
    const html = `<p>${"x".repeat(8.5e6 - 8)}—</p>`;
    await gadget.initializeBlocks({ blocks: [{ id: "intro", html: "<p>Intro</p>" }, { id: "body", html }], title: "Doc", senderId: "c1" });
    // Not a page's worth too many, but one block too large: no page helps, so the reply says so.
    for (const args of [{ ids: "body" }, { offset: 1, limit: 1 }, {}]) {
      const read = gadget.getBlocks(args);
      await expect(read).rejects.toThrow(DocumentLimitError);
      await expect(read).rejects.toMatchObject({ code: "read_too_large", message: expect.stringMatching(/^This block exceeds 24 MiB.*markdown: false/) });
    }
    const [alone] = await gadget.getBlocks({ ids: "body", markdown: false });
    expect(alone).toEqual({ id: "body", type: "p", version: 1, html });
    const { blocks: [listed] } = await gadget.listBlocks({ offset: 1, limit: 1 });
    expect(listed.markdown).toHaveLength(8.5e6 - 7);
  }, 20_000);

  // A saved ragged table whose padded Markdown exceeds 24 MiB (e.g. wide header + single-cell body
  // rows) rejects Markdown reads with read_too_large before allocating rows, while HTML reads work.
  it("refuses Markdown reads of a ragged table before padding blowup, while HTML-only reads succeed", async () => {
    const { gadget } = inMemoryGadget();
    const html = `<table><tbody><tr>${"<th>a</th>".repeat(1_000)}</tr>${"<tr><td>x</td></tr>".repeat(100_000)}</tbody></table>`;
    await gadget.initializeBlocks({ blocks: [{ id: "ragged", html }], title: "Doc", senderId: "c1" });
    await expect(gadget.listBlocks({ limit: 1 })).rejects.toMatchObject({
      code: "read_too_large",
      message: expect.stringMatching(/^This block's Markdown exceeds 24 MiB.*markdown: false/),
    });
    await expect(gadget.getBlocks({ ids: ["ragged"] })).rejects.toMatchObject({
      code: "read_too_large",
      message: expect.stringMatching(/^This block exceeds 24 MiB.*markdown: false/),
    });
    await expect(gadget.getMarkdown()).rejects.toMatchObject({
      code: "read_too_large",
      message: expect.stringMatching(/^The document's Markdown exceeds 24 MiB/),
    });
    const [raw] = await gadget.getBlocks({ ids: ["ragged"], markdown: false });
    expect(raw).toEqual({ id: "ragged", type: "table", version: 1, html });
  }, 20_000);
});

// Fixtures are what the previous Docs blueprint stored, captured from its build: blocks typed and
// formatted in its editor (Chrome's list command nests the list in the paragraph; an inserted image
// is a bare top-level <img>), its title field, and its legacy keys.
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const OLD_BLOCKS = {
  title: '<h1 class="doc-title" data-block-id="b_2f75b646-1482-4bf5-b4c7-63718fcbfbc0">Project plan</h1>',
  centered: '<p data-block-id="b_5e7fb298-86f3-423b-a0b6-d0a3d69ff80d" style="text-align: center;">Centered paragraph</p>',
  bullets: '<p data-block-id="b_7a6c0008-1227-4e05-a39d-c1ebc5c9cb43"><ul><li>Bullet one</li><li>Bullet two</li><ul><li>Nested bullet</li></ul></ul></p>',
  numbers: '<p data-block-id="b_e7667080-5e95-4c10-a557-56f738047fcc"><ol><li>Number one</li><li>Number two</li></ol></p>',
  indent: '<blockquote style="margin: 0 0 0 40px; border: none; padding: 0px;" data-block-id="b_e5555893-22d0-4158-b510-f40dfe04d722"><p data-block-id="b_69a62f32-2a6e-4fe7-a76b-f7dd9e7d10ac">Indented paragraph</p></blockquote>',
  sized: '<p data-block-id="b_59774360-6f8d-40fc-b9e7-43538630d82f">Font <font style="font-size: 30pt;">sized 30</font> run here</p>',
  rule: '<hr id="null" data-block-id="b_67118c8b-4fd4-45a1-8b1b-607a714b8be0">',
  image: `<img class="doc-image" draggable="true" src="${PNG}" alt="Chart" style="width: 320px;" data-block-id="b_abc80224-944e-424b-8666-907676f2712a">`,
};
function oldDocument(title = "Quarterly Project Plan"): StoredDocument {
  const blocks = Object.entries(OLD_BLOCKS).map(([id, html]) => ({ id, html, version: id === "title" || id === "rule" || id === "image" || id === "indent" ? 1 : 2 }));
  return { revision: 3, title, blocks, lastModified: 1_700_000_000_000 };
}

describe("documents from earlier editors", () => {
  it("rebuilds blocks the editor can't show and keeps the old title field out of the page", async () => {
    const { gadget, stored: map, ready, writes } = inMemoryGadget({ "document:v2": oldDocument() });
    await ready;
    // Stored block by block, repaired, in one write; the whole-document record is kept.
    expect(map.get("document:v2")).toEqual(oldDocument());
    expect(writes).toEqual(["put doc:meta", ...Object.keys(OLD_BLOCKS).map((id) => `put b:${id}`)]);
    const doc = stored(map);
    expect(doc).toMatchObject({ revision: 4, title: "Quarterly Project Plan", lastModified: 1_700_000_000_000 });
    expect(doc.blocks.some((b) => b.html.includes("Quarterly Project Plan"))).toBe(false);
    const byId = new Map(doc.blocks.map((b) => [b.id, b]));
    expect(byId.get("bullets")).toEqual({ id: "bullets", html: "<ul><li>Bullet one</li><li>Bullet two</li><ul><li>Nested bullet</li></ul></ul>", version: 3 });
    expect(byId.get("numbers")).toEqual({ id: "numbers", html: "<ol><li>Number one</li><li>Number two</li></ol>", version: 3 });
    expect(byId.get("image")).toEqual({ id: "image", html: `<p>${OLD_BLOCKS.image}</p>`, version: 2 });
    // Sound blocks, sized runs and indents included, are left exactly as they were.
    for (const id of ["title", "centered", "indent", "sized", "rule"] as const) expect(byId.get(id)).toMatchObject({ html: OLD_BLOCKS[id] });
    expect(doc.blocks.map((b) => b.id)).toEqual(Object.keys(OLD_BLOCKS));
    expect((await gadget.listBlocks()).blocks.map((b) => b.type)).toEqual(["h1", "p", "ul", "ol", "p", "p", "divider", "image"]);
    expect(await gadget.getMarkdown()).toContain("- Bullet one\n- Bullet two\n  - Nested bullet\n\n1. Number one\n2. Number two");

    // Idempotent: the next start finds nothing to do.
    const again = inMemoryGadget(map);
    await again.ready;
    expect(again.writes).toEqual([]);
    expect(stored(map)).toEqual(doc);
    expect(await again.gadget.getDocument()).toEqual(doc);
  });

  it("repairs a block of a document stored block by block, writing only that block", async () => {
    const map = new Map<string, unknown>([
      ["doc:meta", { v: 3, revision: 2, title: "Doc", order: ["ok", "numbers"], lastModified: 1 }],
      ["b:ok", { id: "ok", version: 1, html: "<p>fine</p>" }],
      ["b:numbers", { id: "numbers", version: 1, html: OLD_BLOCKS.numbers }],
    ]);
    const { ready, writes } = inMemoryGadget(map);
    await ready;
    expect(writes).toEqual(["put doc:meta", "put b:numbers"]);
    expect(stored(map)).toEqual({ revision: 3, title: "Doc", lastModified: 1, blocks: [
      { id: "ok", html: "<p>fine</p>", version: 1 },
      { id: "numbers", html: "<ol><li>Number one</li><li>Number two</li></ol>", version: 2 },
    ] });
  });

  it("keeps inline runs around a nested block in a copy of their line", () => {
    const doc = upgradeStoredDocument({ revision: 1, title: "Untitled document", lastModified: 1, blocks: [
      { id: "a", html: '<p data-block-id="a" style="text-align: center;">Lead <b>in</b><ol><li>x</li></ol>tail</p>', version: 4 },
    ] });
    expect(doc!.blocks.map((b) => b.html)).toEqual(['<p style="text-align: center;">Lead <b>in</b></p>', "<ol><li>x</li></ol>", '<p style="text-align: center;">tail</p>']);
    expect(doc!.blocks.map((b) => [b.id === "a", b.version])).toEqual([[true, 5], [false, 1], [false, 1]]);
  });

  it("leaves a current document alone", () => {
    expect(upgradeStoredDocument({ ...oldDocument(), blocks: [{ id: "t", html: "<p>fine</p>", version: 1 }] })).toBeNull();
  });

  it("converts a document from before blocks as the object starts, keeping its legacy keys", async () => {
    const legacy = { content: `<h1>Legacy doc</h1><p>Old <b>bold</b> text<br>second line</p>text at root<ul><li>one</li></ul><img src="${PNG}" style="width:200px">`, title: "Legacy Title", lastModified: 1_690_000_000_000 };
    const { gadget, stored: map, ready } = inMemoryGadget(legacy);
    await ready;
    expect((await gadget.listBlocks()).blocks.map((b) => b.markdown)).toEqual([
      "# Legacy doc", "Old **bold** text\\\nsecond line", "text at root", "- one", `![](${PNG})`,
    ]);
    expect(map.get("content")).toBe(legacy.content);
    expect(map.get("title")).toBe("Legacy Title");
    expect(stored(map)).toMatchObject({ revision: 1, title: "Legacy Title", blocks: { length: 5 } });
    expect(map.has("document:v2")).toBe(false);
  });
});

// The previous release reads and writes `document:v2`, and a preview of this one can be discarded.
const v2 = (text: string, revision = 2): StoredDocument => ({ revision, title: "Doc", lastModified: 5, blocks: [{ id: "a", html: `<p>${text}</p>`, version: 1 }, { id: "b", html: "<p>two</p>", version: 1 }] });
const edit = (gadget: Gadget, html: string, baseVersion = 1) => gadget.applyOperation({ senderId: "c1", upserts: [{ id: "a", html, baseVersion }] });

describe("documents kept for the release before blocks were stored one by one", () => {
  it("opens one without writing anything", async () => {
    const { gadget, stored: map, ready, writes } = inMemoryGadget({ "document:v2": v2("one") });
    await ready;
    expect(await gadget.getDocument()).toEqual(v2("one"));
    expect((await gadget.listBlocks()).blocks.map((b) => b.markdown)).toEqual(["one", "two"]);
    expect(writes).toEqual([]);
    expect([...map.keys()]).toEqual(["document:v2"]);
  });

  it("stores the whole document block by block on its first save, and keeps it", async () => {
    const { gadget, stored: map, ready, writes } = inMemoryGadget({ "document:v2": v2("one") });
    await ready;
    await edit(gadget, "<p>ONE</p>");
    expect(writes).toEqual(["put doc:meta", "put b:a", "put b:b"]);
    expect(map.get("document:v2")).toEqual(v2("one"));
    expect((map.get("doc:meta") as { legacyHash: string }).legacyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored(map)).toMatchObject({ revision: 3, blocks: [{ id: "a", html: "<p>ONE</p>", version: 2 }, { id: "b", version: 1 }] });
    // The next start opens the blocks, not the whole document they came from.
    const again = inMemoryGadget(map);
    await again.ready;
    expect((await again.gadget.getDocument()).blocks![0]).toEqual({ id: "a", html: "<p>ONE</p>", version: 2 });
    expect(again.writes).toEqual([]);
  });

  // That release reads `lastSaves` as an array: this one keeps each editor's own under `doc:save:<id>`.
  it("carries the release's last saves over, and leaves them for it", async () => {
    const theirs = [{ senderId: "c0", seq: 4, versions: [["b", 1]] }];
    const { gadget, stored: map, ready, writes } = inMemoryGadget({ "document:v2": v2("one"), lastSaves: theirs });
    await ready;
    expect((await gadget.subscribe(subscriber().callbacks, { clientId: "c0" })).lastSave).toEqual({ seq: 4, versions: [["b", 1]] });
    await gadget.applyOperation({ senderId: "c1", seq: 1, upserts: [{ id: "a", html: "<p>ONE</p>", baseVersion: 1 }] });
    expect(writes).toEqual(["put doc:meta", "put doc:save:c0", "put doc:save:c1", "put doc:save-order", "put b:a", "put b:b"]);
    expect(map.get("lastSaves")).toEqual(theirs);
    expect(map.get("doc:save:c0")).toEqual(theirs[0]);
    expect(map.get("doc:save:c1")).toEqual({ senderId: "c1", seq: 1, versions: [["a", 2]] });
    expect(map.get("doc:save-order")).toEqual(["doc:save:c0", "doc:save:c1"]);
    const again = inMemoryGadget(map);
    await again.ready;
    expect((await again.gadget.subscribe(subscriber().callbacks, { clientId: "c1" })).lastSave).toEqual({ seq: 1, versions: [["a", 2]] });
    expect((await again.gadget.subscribe(subscriber().callbacks, { clientId: "c0" })).lastSave).toEqual({ seq: 4, versions: [["b", 1]] });
  });

  // An editor of that release reconnecting later is still told its last save.
  it("carries them over on a first save from the block API, the latest of each editor's", async () => {
    const theirs = [{ senderId: "c0", seq: 4, versions: [["b", 1]] }, { senderId: "c1", seq: 1, versions: [["a", 1]] }, { senderId: "c0", seq: 5, versions: [["a", 1]] }, { seq: 6 }, null];
    const { gadget, stored: map, ready, writes } = inMemoryGadget({ "document:v2": v2("one"), lastSaves: theirs });
    await ready;
    await gadget.updateBlock({ id: "b", text: "TWO" });
    expect(writes).toEqual(["put doc:meta", "put doc:save:c1", "put doc:save:c0", "put doc:save-order", "put b:a", "put b:b"]);
    expect(map.get("doc:save-order")).toEqual(["doc:save:c1", "doc:save:c0"]);
    expect(map.get("lastSaves")).toEqual(theirs);
    const again = inMemoryGadget(map);
    await again.ready;
    expect((await again.gadget.subscribe(subscriber().callbacks, { clientId: "c0" })).lastSave).toEqual({ seq: 5, versions: [["a", 1]] });
    expect((await again.gadget.subscribe(subscriber().callbacks, { clientId: "c1" })).lastSave).toEqual({ seq: 1, versions: [["a", 1]] });
  });

  // As the editor reconnecting isn't told one, a save too large to tell beside the document isn't kept.
  it("carries over only the last saves small enough to tell", async () => {
    const huge = { senderId: "c0", seq: 9, versions: Array.from({ length: 50_000 }, (_, i) => [`${"x".repeat(90)}${i}`, 1]) };
    const theirs = [{ senderId: "c1", seq: 1, versions: [["a", 1]] }, huge];
    const { gadget, stored: map, ready, writes } = inMemoryGadget({ "document:v2": v2("one"), lastSaves: theirs });
    await ready;
    expect(await gadget.updateBlock({ id: "b", text: "TWO" })).toMatchObject({ status: "applied", revision: 3 });
    expect(writes).toEqual(["put doc:meta", "put doc:save:c1", "put doc:save-order", "put b:a", "put b:b"]);
    expect(map.get("doc:save-order")).toEqual(["doc:save:c1"]);
    expect(map.get("lastSaves")).toEqual(theirs);
    const again = inMemoryGadget(map);
    await again.ready;
    expect((await again.gadget.subscribe(subscriber().callbacks, { clientId: "c1" })).lastSave).toEqual({ seq: 1, versions: [["a", 1]] });
    expect((await again.gadget.subscribe(subscriber().callbacks, { clientId: "c0" })).lastSave).toBeUndefined();
  }, 20_000);

  it("opens the whole document again once the release before saves to it, and replaces the stale blocks", async () => {
    const first = inMemoryGadget({ "document:v2": v2("one") });
    await first.ready;
    await edit(first.gadget, "<p>ONE</p>");
    await first.gadget.applyOperation({ senderId: "c1", upserts: [{ id: "gone", html: "<p>stale</p>", baseVersion: 0 }], order: ["a", "gone", "b"] });
    const map = first.stored;
    // That release, after the preview was discarded: it knows only `document:v2`.
    const newer = { ...v2("newer", 7), blocks: [{ id: "a", html: "<p>newer</p>", version: 4 }] };
    map.set("document:v2", newer);
    map.set("lastSaves", [{ senderId: "c1", seq: 3, versions: [["a", 4]] }]);
    map.set("doc:save-order", ["doc:save:c1"]);
    map.set("doc:save:c1", { senderId: "c1", seq: 9, versions: [["a", 2]] });
    // Where an earlier preview of this release kept them.
    map.set("doc:saves", { chunks: 1 });
    map.set("doc:saves~0", "[]");

    const { gadget, ready, writes, failWrite } = inMemoryGadget(map);
    await ready;
    expect(await gadget.getDocument()).toEqual(newer);
    expect((await gadget.subscribe(subscriber().callbacks, { clientId: "c1" })).lastSave).toEqual({ seq: 3, versions: [["a", 4]] });
    expect(writes).toEqual([]);
    expect(map.has("b:gone")).toBe(true);
    // The first save replaces the stale blocks in one transaction: all of it, or none.
    const before = new Map(map);
    failWrite();
    await expect(edit(gadget, "<p>Newer</p>", 4)).rejects.toThrow("storage is unavailable");
    expect(map).toEqual(before);
    writes.length = 0;
    expect(await edit(gadget, "<p>Newer</p>", 4)).toMatchObject({ status: "applied", revision: 8 });
    expect(writes).toEqual([
      "delete b:a", "delete b:b", "delete b:gone", "delete doc:save-order", "delete doc:save:c1", "delete doc:saves", "delete doc:saves~0",
      "put doc:meta", "put doc:save:c1", "put doc:save-order", "put b:a",
    ]);
    expect([...map.keys()].toSorted()).toEqual(["b:a", "doc:meta", "doc:save-order", "doc:save:c1", "document:v2", "lastSaves"]);
    expect(map.get("doc:save:c1")).toEqual({ senderId: "c1", seq: 3, versions: [["a", 4]] });
    expect(map.get("document:v2")).toEqual(newer);
    expect(stored(map)).toEqual({ revision: 8, title: "Doc", lastModified: expect.any(Number), blocks: [{ id: "a", html: "<p>Newer</p>", version: 5 }] });
    const again = inMemoryGadget(map);
    await again.ready;
    expect(await again.gadget.getDocument()).toEqual(stored(map));
  });
});

describe("storage", () => {
  const blocks = (ids: string[]) => ids.map((id) => ({ id, html: `<p>${id}</p>` }));
  const long = (chars: number) => `<p>${"x".repeat(chars - 7)}</p>`;
  const keysOf = (map: Map<string, unknown>, block: string) => [...map.keys()].filter((k) => k === `b:${block}` || k.startsWith(`b:${block}~`)).toSorted();

  it("writes the meta record and only the blocks an edit changes", async () => {
    const { gadget, writes } = inMemoryGadget();
    await gadget.initializeBlocks({ blocks: blocks(["a", "b", "c"]), title: "Doc", senderId: "c1" });
    writes.length = 0;
    await gadget.applyOperation({ senderId: "c1", seq: 1, upserts: [{ id: "b", html: "<p>B</p>", baseVersion: 1 }], order: ["a", "b", "c"] });
    expect(writes).toEqual(["put doc:meta", "put doc:save:c1", "put doc:save-order", "put b:b"]);
    writes.length = 0;
    await gadget.updateBlock({ id: "c", text: "C" });
    expect(writes).toEqual(["put doc:meta", "put b:c"]);
    writes.length = 0;
    await gadget.moveBlocks({ ids: ["a"], index: -1 });
    expect(writes).toEqual(["put doc:meta"]);
    writes.length = 0;
    await gadget.deleteBlocks({ ids: "a" });
    expect(writes).toEqual(["put doc:meta", "delete b:a"]);
  });

  it("splits a long block into chunks that survive a restart, and deletes the chunks it no longer needs", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    const html = long(2_500_000);
    await gadget.initializeBlocks({ blocks: [{ id: "img", html }, ...blocks(["p"])], title: "Doc", senderId: "c1" });
    expect(map.get("b:img")).toEqual({ id: "img", version: 1, html: "", chunks: 3 });
    expect(["b:img~0", "b:img~1", "b:img~2"].map((k) => (map.get(k) as string).length)).toEqual([1_000_000, 1_000_000, 500_000]);

    const restarted = inMemoryGadget(map);
    await restarted.ready;
    expect(await restarted.gadget.getDocument()).toEqual({ revision: 1, title: "Doc", lastModified: expect.any(Number), blocks: [{ id: "img", html, version: 1 }, { id: "p", html: "<p>p</p>", version: 1 }] });

    const save = (html: string, baseVersion: number) => restarted.gadget.applyOperation({ senderId: "c1", upserts: [{ id: "img", html, baseVersion }] });
    await save(long(1_500_000), 1);
    expect(keysOf(map, "img")).toEqual(["b:img", "b:img~0", "b:img~1"]);
    await save("<p>small</p>", 2);
    expect(keysOf(map, "img")).toEqual(["b:img"]);
    expect(map.get("b:img")).toEqual({ id: "img", version: 3, html: "<p>small</p>" });
    await save(html, 3);
    expect(keysOf(map, "img")).toHaveLength(4);
    await restarted.gadget.applyOperation({ senderId: "c1", deletes: [{ id: "img", baseVersion: 4 }], order: ["p"] });
    expect(keysOf(map, "img")).toEqual([]);
    expect(stored(map).blocks.map((b) => b.id)).toEqual(["p"]);
  });

  // An earlier preview cut a block into 40,000-character chunks. How many a block is in is known
  // from loading it: a save reads no block's record.
  it("deletes every chunk a block was stored in, however finely it was cut", async () => {
    const html = long(100_000);
    const chunked = (id: string) => ({
      [`b:${id}`]: { id, version: 1, html: "", chunks: 3 },
      ...Object.fromEntries([0, 1, 2].map((i) => [`b:${id}~${i}`, html.slice(i * 40_000, (i + 1) * 40_000)])),
    });
    const { gadget, stored: map, ready, reads } = inMemoryGadget({
      "doc:meta": { v: 3, revision: 1, title: "Doc", order: ["one", "two", "three", "p"], lastModified: 1 },
      ...chunked("one"),
      ...chunked("two"),
      ...chunked("three"),
      "b:p": { id: "p", version: 1, html: "<p>p</p>" },
    });
    await ready;
    expect((await gadget.getDocument()).blocks![0]).toEqual({ id: "one", html, version: 1 });
    const blockReads = () => reads.filter((key) => key.startsWith("b:"));
    reads.length = 0;
    const longer = long(1_500_000);
    await gadget.applyOperation({ senderId: "c1", upserts: [
      { id: "one", html: long(60_000), baseVersion: 1 },
      { id: "three", html: longer, baseVersion: 1 },
      { id: "p", html: "<p>P</p>", baseVersion: 1 },
    ], deletes: [{ id: "two", baseVersion: 1 }], order: ["one", "three", "p"] });
    expect(blockReads()).toEqual([]);
    expect(keysOf(map, "one")).toEqual(["b:one"]);
    expect(keysOf(map, "two")).toEqual([]);
    expect(keysOf(map, "three")).toEqual(["b:three", "b:three~0", "b:three~1"]);
    expect(stored(map).blocks).toEqual([
      { id: "one", html: long(60_000), version: 2 },
      { id: "three", html: longer, version: 2 },
      { id: "p", html: "<p>P</p>", version: 2 },
    ]);
    // As saves leave them: a block a save cut into chunks, the next shrinks.
    await gadget.applyOperation({ senderId: "c1", upserts: [{ id: "p", html: longer, baseVersion: 2 }] });
    expect(keysOf(map, "p")).toEqual(["b:p", "b:p~0", "b:p~1"]);
    reads.length = 0;
    await gadget.applyOperation({ senderId: "c1", upserts: [{ id: "three", html: "<p>short</p>", baseVersion: 2 }, { id: "p", html: "<p>short</p>", baseVersion: 3 }] });
    expect(blockReads()).toEqual([]);
    expect(keysOf(map, "three")).toEqual(["b:three"]);
    expect(keysOf(map, "p")).toEqual(["b:p"]);
  }, 20_000);

  // A save that fails is rolled back whole: the chunks stay as they were, and so does what the
  // store knows of them, for a save tried again straight away.
  it("deletes a block's chunks on a save tried again after one that failed", async () => {
    const html = long(100_000);
    const { gadget, stored: map, ready, failWrite } = inMemoryGadget({
      "doc:meta": { v: 3, revision: 1, title: "Doc", order: ["one"], lastModified: 1 },
      "b:one": { id: "one", version: 1, html: "", chunks: 3 },
      ...Object.fromEntries([0, 1, 2].map((i) => [`b:one~${i}`, html.slice(i * 40_000, (i + 1) * 40_000)])),
    });
    await ready;
    const prev = (await gadget.store.load())!;
    const next = { ...prev, revision: 2, blocks: [{ id: "one", html: "<p>short</p>", version: 2 }] };
    failWrite();
    await expect(gadget.store.save(prev, next)).rejects.toThrow("storage is unavailable");
    expect(keysOf(map, "one")).toHaveLength(4);
    await gadget.store.save(prev, next);
    expect(keysOf(map, "one")).toEqual(["b:one"]);
    expect(stored(map).blocks).toEqual(next.blocks);
  });

  // `~` separates a chunk's number from its block's key.
  it("keeps a block whose id looks like a chunk's key apart from that chunk", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    const document = [{ id: "a", html: long(1_500_000) }, { id: "a~0", html: "<p>tilde</p>" }, { id: "50%7E", html: "<p>percent</p>" }];
    await gadget.initializeBlocks({ blocks: document, title: "Doc", senderId: "c1" });
    const restarted = inMemoryGadget(map);
    await restarted.ready;
    expect((await restarted.gadget.getDocument()).blocks).toEqual(document.map((b) => ({ ...b, version: 1 })));
  });

  // A key's UTF-8 can't hold half a surrogate pair: storage would read it back as U+FFFD.
  it("keeps a block whose id has a lone surrogate under a key storage can hold", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    const document = [{ id: "bad\uDC00id", html: long(1_500_000) }, { id: "pair😀", html: "<p>pair</p>" }];
    await gadget.initializeBlocks({ blocks: document, title: "Doc", senderId: "c1" });
    for (const key of map.keys()) expect(new TextDecoder().decode(new TextEncoder().encode(key))).toBe(key);
    expect([...map.keys()].filter((k) => k.startsWith("b:")).toSorted()).toEqual(["b:bad%uDC00id", "b:bad%uDC00id~0", "b:bad%uDC00id~1", "b:pair😀"]);
    const restarted = inMemoryGadget(map);
    await restarted.ready;
    expect((await restarted.gadget.getDocument()).blocks).toEqual(document.map((b) => ({ ...b, version: 1 })));
  });

  // Past 1,000 ids, the order goes in a chunk of its own, so doc:meta stays small.
  it("keeps a long order out of the meta record, and leaves it alone when an edit keeps it", async () => {
    const { gadget, stored: map, writes } = inMemoryGadget();
    const many = blocks(Array.from({ length: 1500 }, (_, i) => `n${i}`));
    await gadget.initializeBlocks({ blocks: many, title: "Doc", senderId: "c1" });
    expect(map.get("doc:meta")).toMatchObject({ orderChunks: 1 });
    expect(map.get("doc:meta")).not.toHaveProperty("order");
    expect(map.get("doc:order~0")).toEqual(many.map((b) => b.id));
    writes.length = 0;
    await gadget.updateBlock({ id: "n700", text: "edited" });
    expect(writes).toEqual(["put doc:meta", "put b:n700"]);
    expect(stored(map).blocks).toHaveLength(1500);

    await gadget.setDocument({ blocks: many.slice(0, 3), title: "Doc", senderId: "c1" });
    expect(map.get("doc:meta")).toMatchObject({ order: ["n0", "n1", "n2"] });
    expect(map.has("doc:order~0")).toBe(false);
  });

  it("keeps the order of a long document in chunks, and back in the meta record once it is short", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    const many = blocks(Array.from({ length: 25_000 }, (_, i) => `n${i}`));
    await gadget.initializeBlocks({ blocks: many, title: "Doc", senderId: "c1" });
    expect(map.get("doc:meta")).toMatchObject({ orderChunks: 3 });
    expect(map.get("doc:meta")).not.toHaveProperty("order");
    expect([0, 1, 2].map((n) => (map.get(`doc:order~${n}`) as string[]).length)).toEqual([10_000, 10_000, 5000]);
    const restarted = inMemoryGadget(map);
    await restarted.ready;
    expect((await restarted.gadget.getDocument()).blocks!.map((b) => b.id)).toEqual(many.map((b) => b.id));

    await restarted.gadget.setDocument({ blocks: many.slice(0, 15_000), title: "Doc", senderId: "c1" });
    expect([...map.keys()].filter((k) => k.startsWith("doc:order~"))).toEqual(["doc:order~0", "doc:order~1"]);
    await restarted.gadget.setDocument({ blocks: many.slice(0, 3), title: "Doc", senderId: "c1" });
    expect([...map.keys()].filter((k) => k.startsWith("doc:"))).toEqual(["doc:meta"]);
    expect(map.get("doc:meta")).toMatchObject({ order: ["n0", "n1", "n2"] });
    expect(stored(map).blocks.map((b) => b.id)).toEqual(["n0", "n1", "n2"]);
  }, 20_000);

  // A save writes its sender's last save alone, and the list of editors only when it changes.
  it("keeps each editor's last save under its own key", async () => {
    const { gadget, stored: map, writes, reads } = inMemoryGadget();
    const ids = Array.from({ length: 3000 }, (_, i) => `n${i}`);
    await gadget.initializeBlocks({ blocks: blocks(ids), title: "Doc", senderId: "c1" });
    await gadget.applyOperation({ senderId: "c1", seq: 1, upserts: [{ id: "n0", html: "<p>zero</p>", baseVersion: 1 }] });
    expect(map.get("doc:save-order")).toEqual(["doc:save:c1"]);
    // The same editor again: a long paste, recorded under its key alone.
    writes.length = 0;
    const { blocks: current } = await gadget.getDocument();
    await gadget.applyOperation({ senderId: "c1", seq: 2, upserts: current!.map((b) => ({ id: b.id, html: `<p>${b.id}!</p>`, baseVersion: b.version })) });
    expect(writes.filter((w) => !w.startsWith("put b:"))).toEqual(["put doc:meta", "put doc:save:c1"]);
    // Another editor: its own save and the list, the first's long one neither read nor written.
    writes.length = reads.length = 0;
    await gadget.applyOperation({ senderId: "c2", seq: 1, upserts: [{ id: "n1", html: "<p>one</p>", baseVersion: 2 }] });
    expect(writes).toEqual(["put doc:meta", "put doc:save:c2", "put doc:save-order", "put b:n1"]);
    expect(reads).not.toContain("doc:save:c1");
    expect(map.get("doc:save-order")).toEqual(["doc:save:c1", "doc:save:c2"]);

    const restarted = inMemoryGadget(map);
    await restarted.ready;
    expect((await restarted.gadget.subscribe(subscriber().callbacks, { clientId: "c1" })).lastSave).toEqual({ seq: 2, versions: ids.map((id) => [id, id === "n0" ? 3 : 2]) });
    expect((await restarted.gadget.subscribe(subscriber().callbacks, { clientId: "c2" })).lastSave).toEqual({ seq: 1, versions: [["n1", 3]] });
    expect((await restarted.gadget.subscribe(subscriber().callbacks, { clientId: "c3" })).lastSave).toBeUndefined();
  }, 20_000);

  it("keeps the last saves of the most recent editors, deleting the oldest's", async () => {
    const { gadget, stored: map, writes } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    let version = 1;
    const save = async (senderId: string) => {
      writes.length = 0;
      await gadget.applyOperation({ senderId, seq: 1, upserts: [{ id: "a", html: `<p>${senderId}</p>`, baseVersion: version++ }] });
    };
    for (let i = 0; i <= MAX_LAST_SAVES; i++) await save(`c${i}`);
    expect(writes).toEqual(["put doc:meta", `put doc:save:c${MAX_LAST_SAVES}`, "put doc:save-order", "put b:a", "delete doc:save:c0"]);
    const newest = Array.from({ length: MAX_LAST_SAVES }, (_, i) => `doc:save:c${i + 1}`);
    expect(map.get("doc:save-order")).toEqual(newest);
    expect([...map.keys()].filter((k) => k.startsWith("doc:save:")).toSorted()).toEqual(newest.toSorted());
    // An editor saving again is the newest: the next to go is the one after it.
    await save("c1");
    await save("late");
    expect(writes).toContain("delete doc:save:c2");
    expect(map.has("doc:save:c1")).toBe(true);

    const restarted = inMemoryGadget(map);
    await restarted.ready;
    expect((await restarted.gadget.subscribe(subscriber().callbacks, { clientId: "c0" })).lastSave).toBeUndefined();
    expect((await restarted.gadget.subscribe(subscriber().callbacks, { clientId: "c1" })).lastSave).toEqual({ seq: 1, versions: [["a", version - 1]] });
  });

  // A key holds at most 2 KiB: a senderId that long is kept under its hash, and so listed.
  it("keeps the last save of an editor with a long senderId under its hash", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    const longId = "é".repeat(1000);
    await gadget.applyOperation({ senderId: longId, seq: 7, upserts: [{ id: "a", html: "<p>long</p>", baseVersion: 1 }] });
    const [key, ...others] = [...map.keys()].filter((k) => k.startsWith("doc:save~"));
    expect(key).toMatch(/^doc:save~[0-9a-f]{64}$/);
    expect(others).toEqual([]);
    expect(map.get("doc:save-order")).toEqual([key]);

    const restarted = inMemoryGadget(map);
    await restarted.ready;
    expect((await restarted.gadget.subscribe(subscriber().callbacks, { clientId: longId })).lastSave).toEqual({ seq: 7, versions: [["a", 2]] });
    for (let i = 0; i < MAX_LAST_SAVES; i++) await restarted.gadget.applyOperation({ senderId: `c${i}`, seq: 1, upserts: [{ id: "a", html: `<p>${i}</p>`, baseVersion: i + 2 }] });
    expect(map.has(key!)).toBe(false);
    expect(map.get("doc:save-order")).not.toContain(key);
  });

  // An earlier preview of this release kept every last save under `doc:saves`, in chunks over 32k.
  it("takes a sequenced save over an earlier preview's last saves", async () => {
    const { gadget, stored: map, ready } = inMemoryGadget({
      "doc:meta": { v: 3, revision: 1, title: "Doc", order: ["a"], lastModified: 1 },
      "b:a": { id: "a", version: 1, html: "<p>a</p>" },
      "doc:saves": { chunks: 2 },
      "doc:saves~0": "[{\"senderId\":",
      "doc:saves~1": "\"c1\",\"seq\":1,\"versions\":[]}]",
    });
    await ready;
    expect(await gadget.applyOperation({ senderId: "c1", seq: 2, upserts: [{ id: "a", html: "<p>A</p>", baseVersion: 1 }] })).toMatchObject({ status: "applied", revision: 2 });
    expect(map.get("doc:save-order")).toEqual(["doc:save:c1"]);
    expect((await gadget.subscribe(subscriber().callbacks, { clientId: "c1" })).lastSave).toEqual({ seq: 2, versions: [["a", 2]] });
  });

  // At 8 MB a key and its value, the longest block a save allows takes ten chunks.
  it("keeps the longest block in chunks well under storage's limit", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    const html = long(MAX_BLOCK_CHARS);
    await gadget.initializeBlocks({ blocks: [{ id: "img", html }], title: "Doc", senderId: "c1" });
    expect(keysOf(map, "img")).toHaveLength(11);
    for (const value of map.values()) expect(textBytes(JSON.stringify(value))).toBeLessThan(4_000_000);
    expect(stored(map).blocks).toEqual([{ id: "img", html, version: 1 }]);
  }, 20_000);

  // What a message takes, so a document is measured as loading it will be: in UTF-8 with JSON's
  // escapes, or as a structured clone, at two bytes a code unit once one is over 0xFF.
  it.each([
    ["ASCII with escapes", 'say "hi" \\ \n\t\u0001'],
    ["Latin-1", "café"],
    ["wide", "plan € 中"],
    ["a surrogate pair", "ok 😀"],
    ["lone surrogates", "\ud800x\udc00"],
  ])("measures %s as a message holds it", (_, text) => {
    const json = new TextEncoder().encode(JSON.stringify(text)).length;
    expect(textBytes(text)).toBe(Math.max(json, /[^\0-\xff]/.test(text) ? text.length * 2 : text.length));
  });

  // 15,000 ids of 100 characters, 4.5 MB in UTF-8 (1.6M characters): more than one save records.
  const manyBlocks = Array.from({ length: 15_000 }, (_, i) => String(i).padStart(6, "0") + "中".repeat(94));

  // Past 24 MiB, loading the document would fail for good: a save that grows it past that is
  // refused, by any writer, before anything is stored or told. An editor is answered, so it can
  // carry on; the block API throws.
  it("refuses a save that grows the document past its budget, in bytes, keeping what is stored", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    // 3M characters, 9 MB in UTF-8: two fit, a third is over.
    const euros = "€".repeat(3e6), html = `<p>${euros}</p>`;
    await gadget.applyOperation({ senderId: "c1", upserts: [{ id: "a", html, baseVersion: 1 }] });
    await gadget.applyOperation({ senderId: "c1", seq: 1, upserts: [{ id: "c", html, baseVersion: 0 }], order: ["a", "b", "c"] });
    const before = new Map(map);
    const { callbacks, events } = subscriber();
    await gadget.subscribe(callbacks);
    const tooLarge = "document is too large to save";
    expect(await gadget.applyOperation({ senderId: "c1", seq: 2, upserts: [{ id: "d", html, baseVersion: 0 }], order: ["a", "b", "c", "d"] }))
      .toEqual({ status: "rejected", revision: 3, order: ["a", "b", "c"], conflicts: [], reason: expect.stringMatching(/24 MiB/) });
    await expect(gadget.setDocument({ blocks: ["a", "b", "c"].map((id) => ({ id, html })), title: "Doc", senderId: "c1" })).rejects.toThrow(DocumentLimitError);
    await expect(gadget.insertBlocks({ blocks: [euros] })).rejects.toThrow(tooLarge);
    expect(map).toEqual(before);
    expect(events).toEqual([]);
    // The editor reconnecting is told the document and its last save that was stored.
    expect(await gadget.subscribe(subscriber().callbacks, { clientId: "c1" })).toMatchObject({ revision: 3, blocks: [{ id: "a" }, { id: "b" }, { id: "c" }], lastSave: { seq: 1, versions: [["c", 3]] } });
    expect(await gadget.applyOperation({ senderId: "c1", upserts: [{ id: "b", html: "<p>2</p>", baseVersion: 1 }] })).toMatchObject({ status: "applied", revision: 4 });
  }, 20_000);

  // An editor reconnecting is told its last save beside the document: one too large to fit the
  // message with it is refused, before anything is stored.
  it("refuses a save that touches too many blocks to record, in bytes, keeping what is stored", async () => {
    const { gadget, stored: map } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    const before = new Map(map);
    const upserts = manyBlocks.map((id) => ({ id, html: "<p>x</p>", baseVersion: 0 }));
    expect(await gadget.applyOperation({ senderId: "c1", seq: 1, upserts }))
      .toEqual({ status: "rejected", revision: 1, order: ["a", "b"], conflicts: [], reason: expect.stringMatching(/4 MiB/) });
    expect(map).toEqual(before);
    expect(await gadget.getDocument()).toMatchObject({ revision: 1, blocks: [{ id: "a" }, { id: "b" }] });
    expect(await gadget.applyOperation({ senderId: "c1", seq: 2, upserts: upserts.slice(0, 1000) })).toMatchObject({ status: "applied", revision: 2 });
  }, 20_000);

  // However it came to be stored, a last save too large to tell beside the document isn't told.
  it("leaves out an editor's last save too large to tell", async () => {
    const { gadget, ready } = inMemoryGadget({
      "doc:meta": { v: 3, revision: 2, title: "Doc", order: ["a"], lastModified: 1 },
      "b:a": { id: "a", version: 2, html: "<p>a</p>" },
      "doc:save-order": ["doc:save:c1", "doc:save:c2"],
      "doc:save:c1": { senderId: "c1", seq: 1, versions: manyBlocks.map((id) => [id, 2]) },
      "doc:save:c2": { senderId: "c2", seq: 4, versions: [["a", 2]] },
    });
    await ready;
    expect(await gadget.subscribe(subscriber().callbacks, { clientId: "c1" })).toMatchObject({ revision: 2, lastSave: undefined });
    expect(await gadget.subscribe(subscriber().callbacks, { clientId: "c2" })).toMatchObject({ lastSave: { seq: 4, versions: [["a", 2]] } });
  }, 20_000);

  // One stored before the budget, or by the release before it, can still be shrunk.
  it("lets a document already over its budget shrink, but not grow", async () => {
    const euros = "€".repeat(3e6), html = `<p>${euros}</p>`, ids = ["a", "b", "c"];
    const { gadget, ready } = inMemoryGadget({
      "doc:meta": { v: 3, revision: 1, title: "Doc", order: ids, lastModified: 1 },
      ...Object.fromEntries(ids.map((id) => [`b:${id}`, { id, version: 1, html }])),
    });
    await ready;
    expect(await gadget.getDocument()).toMatchObject({ revision: 1 });
    expect(await gadget.applyOperation({ senderId: "c1", upserts: [{ id: "a", html: `<p>${euros}!</p>`, baseVersion: 1 }] })).toMatchObject({ status: "rejected", revision: 1 });
    expect(await gadget.applyOperation({ senderId: "c1", upserts: [{ id: "b", html: "<p>€</p>", baseVersion: 1 }] })).toMatchObject({ status: "applied", revision: 2 });
    expect(await gadget.deleteBlocks({ ids: "c" })).toMatchObject({ status: "applied", revision: 3 });
  }, 20_000);

  // A write that fails may have stored nothing: the next read is storage's, not the failed document.
  it("forgets the document it holds when a write fails", async () => {
    const { gadget, failWrite } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    failWrite();
    await expect(gadget.applyOperation({ senderId: "c1", upserts: [{ id: "a", html: "<p>lost</p>", baseVersion: 1 }] })).rejects.toThrow("storage is unavailable");
    expect(await gadget.getDocument()).toMatchObject({ revision: 1, blocks: [{ id: "a", html: "<p>one</p>", version: 1 }, { id: "b", version: 1 }] });
    expect(await gadget.applyOperation({ senderId: "c1", upserts: [{ id: "a", html: "<p>kept</p>", baseVersion: 1 }] })).toMatchObject({ status: "applied", revision: 2 });
  });

  // A save is one transaction: the writes before a failed one are rolled back with it.
  it("rolls back a save that fails part-way", async () => {
    const { gadget, stored: map, failWrite } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    const before = new Map(map);
    failWrite(2);
    const next = blocks(Array.from({ length: 300 }, (_, i) => `n${i}`));
    await expect(gadget.setDocument({ blocks: next, title: "Doc", senderId: "c1" })).rejects.toThrow("storage is unavailable");
    expect(map).toEqual(before);
    expect(await gadget.getDocument()).toMatchObject({ revision: 1, blocks: [{ id: "a" }, { id: "b" }] });
  });

  // Shown, a document missing part of itself would be saved over what storage still holds.
  it.each([
    ["a block's record", { "b:a": { id: "a", version: 1, html: "<p>a</p>" } }, "b:b"],
    ["a chunk", { "b:a": { id: "a", version: 1, html: "", chunks: 2 }, "b:a~0": "<p>", "b:b": { id: "b", version: 1, html: "<p>b</p>" } }, "b:a~1"],
    ["a chunk of its order", { "doc:meta": { v: 3, revision: 1, title: "Doc", orderChunks: 2, lastModified: 1 }, "doc:order~0": ["a"], "b:a": { id: "a", version: 1, html: "<p>a</p>" } }, "doc:order~1"],
  ])("refuses to load a document missing %s", async (_, records, missing) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { gadget, ready } = inMemoryGadget({ "doc:meta": { v: 3, revision: 1, title: "Doc", order: ["a", "b"], lastModified: 1 }, ...records });
      await ready;
      await expect(gadget.getDocument()).rejects.toThrow(`${missing} is missing`);
      await expect(gadget.listBlocks()).rejects.toThrow(`${missing} is missing`);
    } finally { error.mockRestore(); }
  });

  // subscribe() reads the document and the editor's save receipt inside one mutation-queue turn,
  // so an overlapping save cannot pair a revision-N snapshot with a revision-(N+1) save receipt.
  it("reads the document and save receipt from the same revision during a concurrent save", async () => {
    const { gadget } = inMemoryGadget();
    await gadget.initializeBlocks(init);
    const longId = "editor-" + "x".repeat(140);
    const first = await gadget.applyOperation({
      senderId: longId, seq: 1, upserts: [{ id: "a", html: "<p>v2</p>", baseVersion: 1 }],
    });
    expect(first.revision).toBe(2);
    // Queue a save and subscribe concurrently: the snapshot's revision and lastSave must agree.
    const [saved, snap] = await Promise.all([
      gadget.applyOperation({ senderId: longId, seq: 2, upserts: [{ id: "a", html: "<p>v3</p>", baseVersion: 2 }] }),
      gadget.subscribe(subscriber().callbacks, { clientId: longId }),
    ]);
    expect(saved.revision).toBe(3);
    if (snap.revision === 2) expect(snap.lastSave).toEqual({ seq: 1, versions: [["a", 2]] });
    else expect(snap).toMatchObject({ revision: 3, lastSave: { seq: 2, versions: [["a", 3]] } });
  });

  // Outbound replies and broadcasts stay under the 32 MiB Workers RPC limit: oversized conflict
  // replies ask the client to resync, and oversized operation broadcasts fall back to a snapshot.
  it("bounds outbound save replies and broadcasts past the RPC message limit", async () => {
    // 80k wide-UTF-16 100-char IDs fit a 24 MiB doc (~21.9 MB), yet conflicts + order > 28 MiB.
    const wideId = (i: number) => `Ā${String(i).padStart(99, "0")}`;
    const wideOrder = Array.from({ length: 80_000 }, (_, i) => wideId(i));
    const wideConflicts = wideOrder.map((id) => ({ id, html: "<p>x</p>", version: 2 }));
    expect(operationMessageFits({ order: wideOrder, conflicts: wideConflicts })).toBe(false);
    expect(operationMessageFits({ order: ["a", "b"], conflicts: [{ id: "a", html: "<p>x</p>" }] })).toBe(true);

    // Seed a pre-existing over-budget doc so conflicts/edits cross 28 MiB with only 4 blocks.
    const big = `<p>${"€".repeat(3.4e6)}</p>`, ids = ["a", "b", "c", "d"];
    const { gadget, ready } = inMemoryGadget({
      "doc:meta": { v: 3, revision: 1, title: "Doc", order: ids, lastModified: 1 },
      ...Object.fromEntries(ids.map((id) => [`b:${id}`, { id, version: 1, html: big }])),
    });
    await ready;
    const sub = subscriber();
    await gadget.subscribe(sub.callbacks, { clientId: "other" });
    // Stale delete-all produces 4 huge conflicts (~40 MB > 28 MiB): returns a tiny resync reply.
    const conflictReply = await gadget.applyOperation({
      senderId: "c1", seq: 1, deletes: ids.map((id) => ({ id, baseVersion: 0 })),
    });
    expect(conflictReply).toEqual({ status: "conflict", revision: 1, conflicts: [], resync: true });
    // An agent shrink touching all 4 blocks exceeds 28 MiB as an operation delta: broadcasts snapshot.
    const shorter = `<p>${"€".repeat(3.3e6)}</p>`;
    await gadget.editBlocks((list) => ({
      blocks: list.map((b) => ({ id: b.id, html: shorter })),
      ids: list.map((b) => b.id),
    }));
    expect(sub.events.at(-1)?.type).toBe("snapshot");
  }, 20_000);

  // Past the 4 MiB fast-path threshold, incremental saves reuse cached byte counts for unchanged blocks.
  it("reuses cached block byte counts across incremental saves past 4 MiB", async () => {
    const { gadget } = inMemoryGadget();
    const large = paragraphOfLength(2_500_000);
    await gadget.initializeBlocks({
      blocks: [{ id: "big1", html: large }, { id: "big2", html: large }, { id: "small", html: "<p>one</p>" }],
      title: "Doc", senderId: "c1",
    });
    const spy = vi.spyOn(budget, "blockBytes");
    try {
      // Second save primes the cache on the first over-4-MiB delta if not already primed.
      await gadget.applyOperation({ senderId: "c1", seq: 1, upserts: [{ id: "small", html: "<p>two</p>", baseVersion: 1 }] });
      spy.mockClear();
      // Next single-block edit measures only the changed block, not the two unchanged 2.5M blocks.
      await gadget.applyOperation({ senderId: "c1", seq: 2, upserts: [{ id: "small", html: "<p>three</p>", baseVersion: 2 }] });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith("small", "<p>three</p>");
    } finally {
      spy.mockRestore();
    }
  }, 20_000);
});

describe("ExportHandler", () => {
  const handler = new ExportHandler({} as ExecutionContext, {});
  const exporting = (gadget: Gadget) => gadget as unknown as GadgetStub;

  it("offers Markdown and Word from the server, HTML and PDF from the browser", async () => {
    expect((await handler.getExportFormats()).map(({ id, mode, fileExtension }) => [id, mode, fileExtension])).toEqual([
      ["markdown", "server", ".md"], ["html", "browser", ".html"], ["pdf", "browser", ".pdf"], ["docx", "server", ".docx"],
    ]);
  });

  it("exports Markdown, of the blocks or of legacy content", async () => {
    const { gadget } = inMemoryGadget();
    await gadget.setMarkdown({ markdown: "# T\n\n**b**" });
    expect(await new Response(await handler.export(exporting(gadget), "markdown")).text()).toBe("# T\n\n**b**\n");
    const legacy = inMemoryGadget({ content: "<p><i>old</i></p>" }).gadget;
    expect(await new Response(await handler.export(exporting(legacy), "markdown")).text()).toBe("*old*\n");
  });

  it("exports Word as a ZIP package, and refuses formats it does not produce", async () => {
    const { gadget } = inMemoryGadget();
    await gadget.setMarkdown({ markdown: "hello" });
    const bytes = new Uint8Array(await new Response(await handler.export(exporting(gadget), "docx")).arrayBuffer());
    expect([...bytes.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    await expect(handler.export(exporting(gadget), "pdf")).rejects.toThrow("Unsupported document export format: pdf");
  });

  it("refuses Markdown download of a ragged table before padding blowup", async () => {
    const { gadget } = inMemoryGadget();
    const html = `<table><tbody><tr>${"<th>a</th>".repeat(1_000)}</tr>${"<tr><td>x</td></tr>".repeat(100_000)}</tbody></table>`;
    await gadget.initializeBlocks({ blocks: [{ id: "ragged", html }], title: "Doc", senderId: "c1" });
    await expect(handler.export(exporting(gadget), "markdown")).rejects.toMatchObject({
      code: "read_too_large",
      message: "The document's tables are too large to export as Markdown.",
    });
  }, 20_000);
});
