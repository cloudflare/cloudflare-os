// How the document is kept in the Durable Object's SQLite-backed storage (v3), read and written
// synchronously through `storage.kv`: one small record for the document and one per block, so an
// edit writes the blocks it changed and nothing else, and no value nears the 8 MB a key and its
// value may hold -- a block holding a large screenshot is split into chunks.
//
//   doc:meta       { v: 3, revision, title, order: [blockId], lastModified, legacyHash } -- or, for
//                  a long document, `orderChunks: n` with the order in doc:order~0 … doc:order~<n-1>
//   b:<id>         { id, version, html } -- or, for HTML over CHUNK_CHARS, { id, version, html: "",
//                  chunks: n } with the HTML in b:<id>~0 … b:<id>~<n-1>
//   doc:save:<id>  an editor's last save (see the server's #applyOperationTo), under its senderId --
//                  or, for one over 128 characters, doc:save~<its SHA-256>
//   doc:save-order the keys of the MAX_LAST_SAVES editors' last saves, the newest last
//
// Earlier layouts: `document:v2` (the whole document as one value) is what the previous release of
// this blueprint reads and writes, so it is never deleted: a preview of this release that is
// discarded leaves that release its document. It is loaded as it is, and stored as v3 on the first
// save, with `legacyHash` the hash of the v2 value it came from. Should that release save to
// `document:v2` again, the hash no longer matches and v2 is loaded instead of the stale v3 records,
// which the next save replaces. That release keeps its editors' saves under `lastSaves`, an array
// it alone writes: they are read while its document is, and carried into `doc:save:<id>` by the
// first save that stores v3. Loading never writes. A document from before blocks (the legacy
// `content`/`title`/`lastModified` keys) is not this module's: the server converts it and stores the
// result here.
import * as budget from "./budget.ts";
import { DOC_EXTRA_BYTES, DocumentLimitError, MAX_BLOCK_CHARS, MAX_DOCUMENT_BYTES, documentUnits, fitsLastSave, textBytes } from "./budget.ts";
import type { StoredBlock, StoredDocument } from "./protocol.ts";

const META_KEY = "doc:meta";
const V2_KEY = "document:v2";
const BLOCK_PREFIX = "b:";
const ORDER_PREFIX = "doc:order~";
// The prefix of `doc:save-order`, `doc:save:<id>` and `doc:save~<hash>` alike -- and of `doc:saves`
// and its chunks, where earlier previews of this release kept the last saves.
const SAVE_PREFIX = "doc:save";
const SAVE_ORDER_KEY = "doc:save-order";
const V2_SAVES_KEY = "lastSaves";
/** The editors whose last save is kept. */
export const MAX_LAST_SAVES = 20;
/** The longest HTML a block record holds itself: 1M characters, at most 3 MB in UTF-8. */
export const CHUNK_CHARS = 1_000_000;
// The most ids, and characters of ids, doc:meta holds -- a longer order goes in chunks, so an edit
// that keeps it writes doc:meta small -- and one order chunk holds.
const INLINE_ORDER_IDS = 1000;
const INLINE_ORDER_CHARS = 32_000;
const ORDER_IDS = 10_000;
const ORDER_CHARS = 1_000_000;

interface StoredMeta {
  v: 3;
  revision: number;
  title: string;
  lastModified: number;
  /** The hash of the `document:v2` value this was first stored from; null (or absent) for none. */
  legacyHash?: string | null;
  /** The block ids in order, unless `orderChunks` order chunks hold them. */
  order?: string[];
  orderChunks?: number;
}

interface StoredBlockRecord {
  id: string;
  version: number;
  html: string;
  /** How many `b:<id>~<n>` chunks hold the HTML; absent when `html` holds it. */
  chunks?: number;
}

/** A value to put, under its key. */
type Entry = [key: string, value: unknown];

// `~` separates a chunk's number from its block's key, so an id is escaped to hold none: "%" and "~"
// as "%25" and "%7E". A lone surrogate, which a key's UTF-8 can't hold, is written "%uXXXX". Ids the
// editor and the block API mint (`b_<uuid>`) need none of this, so their keys are `b:<id>` as written.
const keyId = (id: string) =>
  id.replace(/[%~]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, (c) =>
    c === "%" ? "%25" : c === "~" ? "%7E" : `%u${c.charCodeAt(0).toString(16).toUpperCase()}`);
const blockKey = (id: string) => `${BLOCK_PREFIX}${keyId(id)}`;
const chunkKey = (id: string, n: number) => `${blockKey(id)}~${n}`;
const orderKey = (n: number) => `${ORDER_PREFIX}${n}`;
/** The chunks a block's HTML is stored in: none when it fits in its record. */
const chunkCount = (html: string) => (html.length > CHUNK_CHARS ? Math.ceil(html.length / CHUNK_CHARS) : 0);

// A record or chunk that is listed but not stored fails the load: a document missing part of itself
// is never shown, nor saved over what storage still holds.
function need<T>(value: T | undefined, key: string): T {
  if (value === undefined) throw new Error(`Docs: the stored document is incomplete: ${key} is missing.`);
  return value;
}

async function hashOf(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// An editor's last save is kept under its senderId, unless one that long would crowd the key.
const saveKey = async (senderId: string) =>
  senderId.length <= 128 ? `${SAVE_PREFIX}:${keyId(senderId)}` : `${SAVE_PREFIX}~${await hashOf(senderId)}`;

// The release before's last saves (`lastSaves`), by senderId: the latest of each, the newest last.
function legacySaves(value: unknown): Map<string, unknown> {
  const saves = new Map<string, unknown>();
  for (const save of Array.isArray(value) ? value as { senderId?: unknown }[] : []) {
    if (typeof save?.senderId !== "string") continue;
    saves.delete(save.senderId);
    saves.set(save.senderId, save);
  }
  return saves;
}

// The save keys `doc:save-order` holds.
const savedKeys = (value: unknown) => (Array.isArray(value) ? value.filter((key): key is string => typeof key === "string" && /^doc:save[:~]/.test(key)) : []);

/**
 * The stored document, loaded once and kept in memory: every later read is the cached copy, every
 * write is the difference from the document it replaces. A write that fails drops the copy, so the
 * next read loads what storage really holds. Documents handed out are never changed in place.
 */
export class DocumentStore {
  readonly #storage: DurableObjectStorage;
  #doc: Promise<StoredDocument | null> | null = null;
  #legacyHash: string | null = null;
  // Whether storage holds the cached document as v3 records (so a save writes the difference), and
  // in how many order chunks; whether it holds v3 records of an older document, to replace.
  #storedV3 = false;
  #orderChunks = 0;
  #staleV3 = false;
  // The senderIds whose last save is stored, the newest last, as last read or written.
  #saveOrder: string[] | null = null;
  // How many chunks each chunked block of the cached document is stored in (an earlier CHUNK_CHARS
  // may have cut them finer), so a save deletes those it no longer needs without reading a record.
  readonly #blockChunks = new Map<string, number>();
  // Cached exact byte counts per block (by id + HTML identity) so incremental saves past ~4 MiB
  // measure only changed blocks instead of rescanning the whole document.
  readonly #blockBytes = new Map<string, { html: string; bytes: number }>();
  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  /** The document, or null when none is stored (a new one, or one from before blocks). */
  load(): Promise<StoredDocument | null> {
    return this.#doc ??= this.#read().catch((error: unknown) => {
      this.#doc = null;
      this.#saveOrder = null;
      this.#blockChunks.clear();
      this.#blockBytes.clear();
      throw error;
    });
  }

  /**
   * An editor's last save: as `save` last stored it, or -- while the previous release's document
   * is the one loaded, or before this release first stored any -- as that release did.
   */
  async loadSave<T extends { senderId: string }>(senderId: string): Promise<T | undefined> {
    await this.load();
    const kv = this.#storage.kv;
    return (this.#storedV3 ? kv.get(await saveKey(senderId)) : legacySaves(kv.get(V2_SAVES_KEY)).get(senderId)) as T | undefined;
  }

  /**
   * Stores `next` over `prev` (the document as loaded; null, or no blocks, for none stored): the
   * meta record, the sender's `lastSave` if given, and only the blocks that are new or changed, in
   * one transaction. Blocks `next` no longer has, chunks a block no longer needs, and the last save
   * of an editor no longer among the MAX_LAST_SAVES most recent, are deleted. The first save that
   * stores v3 carries the release before's last saves over. A `next` over MAX_DOCUMENT_BYTES is
   * refused, unless it is no larger than `prev`: what is already stored can still be shrunk, or
   * kept as it is. So is a block over MAX_BLOCK_CHARS, unless it was stored so and doesn't grow,
   * and a `lastSave` over MAX_LAST_SAVE_BYTES.
   */
  async save(prev: Pick<StoredDocument, "title" | "blocks"> | null, next: StoredDocument, lastSave?: { senderId: string }): Promise<void> {
    for (const block of next.blocks) {
      if (block.html.length <= MAX_BLOCK_CHARS) continue;
      const old = prev?.blocks.find((b) => b.id === block.id);
      if (!old || block.html.length > old.html.length) throw new DocumentLimitError("block_too_large", "A block is too large to save: it holds more than 10M characters.");
    }
    const measured = new Map<string, { html: string; bytes: number }>();
    if (documentUnits(next) * 6 > MAX_DOCUMENT_BYTES) {
      const nextBytes = this.#measureBytes(next, measured);
      if (nextBytes > MAX_DOCUMENT_BYTES && (!prev || nextBytes > this.#measureBytes(prev))) {
        throw new DocumentLimitError("document_too_large", "The document is too large to save: it would hold more than 24 MiB. Remove or shrink some content or images first.");
      }
    }
    if (lastSave && !fitsLastSave(lastSave)) {
      throw new DocumentLimitError("save_too_large", "This save touches too many blocks at once to record: more than 4 MiB of them. Split it into smaller saves.");
    }
    try {
      const kv = this.#storage.kv;
      const { revision, title, lastModified } = next;
      const order = next.blocks.map((b) => b.id);
      // Order chunks already stored are written again only for an order that changed.
      const kept = this.#storedV3 && this.#orderChunks > 0 && prev?.blocks.length === order.length && prev.blocks.every((b, i) => b.id === order[i]);
      const inline = !kept && order.length <= INLINE_ORDER_IDS && order.reduce((n, id) => n + id.length + 3, 0) <= INLINE_ORDER_CHARS;
      const slices = kept || inline ? [] : orderSlices(order);
      const orderChunks = kept ? this.#orderChunks : slices.length;
      const meta: StoredMeta = { v: 3, revision, title, lastModified, legacyHash: this.#legacyHash, ...(orderChunks ? { orderChunks } : { order }) };
      const puts: Entry[] = [[META_KEY, meta]];
      slices.forEach((ids, n) => puts.push([orderKey(n), ids]));
      const deletes: string[] = [];
      for (let n = orderChunks; n < this.#orderChunks; n++) deletes.push(orderKey(n));
      // The last saves to write, by key: `lastSave` -- and, as v3 is first stored, the release
      // before's, but for any too large to tell (see the server's subscribe).
      const saves = new Map<string, unknown>();
      if (!this.#storedV3) {
        for (const [senderId, save] of legacySaves(kv.get(V2_SAVES_KEY))) if (fitsLastSave(save)) saves.set(await saveKey(senderId), save);
      }
      const savers = this.#storedV3 ? this.#saveOrder ??= savedKeys(kv.get(SAVE_ORDER_KEY)) : [...saves.keys()];
      let saveOrder = savers;
      if (lastSave) {
        const key = await saveKey(lastSave.senderId);
        saves.delete(key);
        saves.set(key, lastSave);
        if (savers.at(-1) !== key) saveOrder = [...savers.filter((k) => k !== key), key];
      }
      const evicted = saveOrder.slice(0, -MAX_LAST_SAVES);
      if (evicted.length) saveOrder = saveOrder.slice(evicted.length);
      for (const key of evicted) saves.delete(key);
      puts.push(...saves);
      if (this.#storedV3 ? saveOrder !== savers : saveOrder.length) puts.push([SAVE_ORDER_KEY, saveOrder]);
      if (this.#storedV3) deletes.push(...evicted);
      // Blocks whose stored chunks change, and how many they are in after.
      const rechunked: [id: string, chunks: number][] = [];
      const staleBytes: string[] = [];
      const before = new Map(this.#storedV3 ? prev?.blocks.map((b) => [b.id, b]) : undefined);
      for (const block of next.blocks) {
        const old = before.get(block.id);
        before.delete(block.id);
        if (old && old.version === block.version && old.html === block.html) continue;
        if (!measured.has(block.id) && this.#blockBytes.has(block.id)) staleBytes.push(block.id);
        puts.push(...blockEntries(block));
        const n = chunkCount(block.html), had = this.#blockChunks.get(block.id) ?? 0;
        for (let i = n; i < had; i++) deletes.push(chunkKey(block.id, i));
        if (n || had) rechunked.push([block.id, n]);
      }
      for (const { id } of before.values()) {
        deletes.push(blockKey(id));
        const had = this.#blockChunks.get(id) ?? 0;
        for (let i = 0; i < had; i++) deletes.push(chunkKey(id, i));
        if (had) rechunked.push([id, 0]);
      }
      const stale = this.#staleV3;
      // One transaction, so a document is never left half written. Stale v3 records go first;
      // those written again are put back after.
      this.#storage.transactionSync(() => {
        if (stale) {
          for (const prefix of [BLOCK_PREFIX, ORDER_PREFIX, SAVE_PREFIX]) {
            for (const doomed of Array.from(kv.list({ prefix }), ([key]) => key)) kv.delete(doomed);
          }
        }
        for (const [key, value] of puts) kv.put(key, value);
        for (const key of deletes) kv.delete(key);
      });
      this.#doc = Promise.resolve(next);
      this.#storedV3 = true;
      this.#staleV3 = false;
      this.#orderChunks = orderChunks;
      this.#saveOrder = saveOrder;
      for (const [id, n] of rechunked) {
        if (n) this.#blockChunks.set(id, n);
        else this.#blockChunks.delete(id);
      }
      for (const [id, entry] of measured) this.#blockBytes.set(id, entry);
      for (const id of staleBytes) this.#blockBytes.delete(id);
      for (const id of before.keys()) this.#blockBytes.delete(id);
    } catch (error) {
      // Any failure, thrown or rejected, drops the cached copy. The chunk counts stand: they are
      // updated only once the transaction is in, and the next load reads them again anyway.
      this.#doc = null;
      this.#saveOrder = null;
      this.#blockBytes.clear();
      throw error;
    }
  }

  async #read(): Promise<StoredDocument | null> {
    const kv = this.#storage.kv;
    const meta = kv.get<StoredMeta>(META_KEY), v2 = kv.get<StoredDocument>(V2_KEY);
    this.#legacyHash = v2 ? await hashOf(v2) : null;
    // v3 stands unless a `document:v2` other than the one it was stored from is there: then the
    // previous release saved after v3 was written, and its document is the newer one.
    const current = !!meta && (!v2 || meta.legacyHash === this.#legacyHash);
    this.#storedV3 = current;
    this.#staleV3 = !!meta && !current;
    this.#orderChunks = current ? meta.orderChunks ?? 0 : 0;
    this.#saveOrder = null;
    this.#blockChunks.clear();
    this.#blockBytes.clear();
    return current ? this.#readBlocks(meta) : v2 ?? null;
  }

  #readBlocks({ revision, title, order: inline, orderChunks, lastModified }: StoredMeta): StoredDocument {
    const kv = this.#storage.kv;
    const get = <T>(key: string) => need(kv.get<T>(key), key);
    const order = orderChunks ? Array.from({ length: orderChunks }, (_, n) => get<string[]>(orderKey(n))).flat() : inline ?? [];
    const blocks = order.map((id): StoredBlock => {
      const { html, chunks: n, version } = get<StoredBlockRecord>(blockKey(id));
      if (!n) return { id, version, html };
      this.#blockChunks.set(id, n);
      return { id, version, html: Array.from({ length: n }, (_, i) => get<string>(chunkKey(id, i))).join("") };
    });
    return { revision, title, blocks, lastModified };
  }

  #measureBytes(doc: Pick<StoredDocument, "title" | "blocks">, into?: Map<string, { html: string; bytes: number }>): number {
    let total = DOC_EXTRA_BYTES + textBytes(doc.title);
    for (const b of doc.blocks) {
      const cached = this.#blockBytes.get(b.id);
      if (cached && cached.html === b.html) {
        total += cached.bytes;
      } else {
        const bytes = budget.blockBytes(b.id, b.html);
        total += bytes;
        (into ?? this.#blockBytes).set(b.id, { html: b.html, bytes });
      }
    }
    return total;
  }
}

// The order in slices of at most ORDER_IDS ids and ORDER_CHARS characters.
function orderSlices(order: string[]): string[][] {
  const slices: string[][] = [[]];
  let chars = 0;
  for (const id of order) {
    const size = id.length + 3;
    if (slices.at(-1)!.length === ORDER_IDS || chars + size > ORDER_CHARS) {
      slices.push([]);
      chars = 0;
    }
    slices.at(-1)!.push(id);
    chars += size;
  }
  return slices;
}

// A block's record and, for long HTML, its chunks.
function blockEntries({ id, version, html }: StoredBlock): Entry[] {
  const n = chunkCount(html);
  if (!n) return [[blockKey(id), { id, version, html } satisfies StoredBlockRecord]];
  const entries: Entry[] = [[blockKey(id), { id, version, html: "", chunks: n } satisfies StoredBlockRecord]];
  for (let i = 0; i < n; i++) entries.push([chunkKey(id, i), html.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS)]);
  return entries;
}
