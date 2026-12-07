// How the document is kept in the Durable Object's storage (v3): one small record for the document
// and one per block, so an edit writes the blocks it changed and nothing else, and no value nears
// the per-value size limit -- a block holding a screenshot is split into chunks.
//
//   doc:meta       { v: 3, revision, title, order: [blockId], lastModified, legacyHash } -- or, for
//                  a long document, `orderChunks: n` with the order in doc:order~0 … doc:order~<n-1>
//   b:<id>         { id, version, html } -- or, for HTML over CHUNK_CHARS, { id, version, html: "",
//                  chunks: n } with the HTML in b:<id>~0 … b:<id>~<n-1>
//   doc:saves      the editors' last saves (see the server's applyOperationLocked) -- or, over
//                  SAVES_CHARS of JSON, { chunks: n } with the JSON in doc:saves~0 … doc:saves~<n-1>
//
// Earlier layouts: `document:v2` (the whole document as one value) is what the previous release of
// this blueprint reads and writes, so it is never deleted: a preview of this release that is
// discarded leaves that release its document. It is loaded as it is, and stored as v3 on the first
// save, with `legacyHash` the hash of the v2 value it came from. Should that release save to
// `document:v2` again, the hash no longer matches and v2 is loaded instead of the stale v3 records,
// which the next save replaces. That release keeps its editors' saves under `lastSaves`, an array
// it alone writes: they are read while its document is, and carried into `doc:saves`. Loading never
// writes. A document from before blocks (the legacy `content`/`title`/`lastModified` keys) is not
// this module's: the server converts it and stores the result here.
import { DocumentLimitError, MAX_BLOCK_CHARS, documentBytes, fitsLastSave, overBudget } from "./budget.ts";
import type { StoredBlock, StoredDocument } from "./protocol.ts";

const META_KEY = "doc:meta";
const V2_KEY = "document:v2";
const BLOCK_PREFIX = "b:";
const ORDER_PREFIX = "doc:order~";
const SAVES_KEY = "doc:saves";
const V2_SAVES_KEY = "lastSaves";
const SAVES_CHARS = 32_000;
/** The longest HTML a block record holds itself: 40k characters stay under 128 KiB even at 3 bytes each. */
export const CHUNK_CHARS = 40_000;
// The most ids, and characters of ids, doc:meta or one order chunk holds.
const ORDER_IDS = 1000;
const ORDER_CHARS = 32_000;
// What one storage call may carry: 128 keys, and for a put about 4M characters of values.
const BATCH_KEYS = 128;
const BATCH_CHARS = 4_000_000;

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

/** A value to put: its key, the value, and about how many characters it stores. */
type Entry = [key: string, value: unknown, size: number];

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
const idChars = (ids: string[]) => ids.reduce((n, id) => n + id.length + 3, 0);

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
  // How many chunks hold the last saves, as last read or written.
  #savesChunks = 0;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
  }

  /** The document, or null when none is stored (a new one, or one from before blocks). */
  load(): Promise<StoredDocument | null> {
    return this.#doc ??= this.#read().catch((error: unknown) => {
      this.#doc = null;
      throw error;
    });
  }

  /**
   * The editors' last saves: as `save` last stored them, or -- while the previous release's
   * document is the one loaded, or before this release first stored any -- as that release did.
   */
  async loadSaves<T>(): Promise<T[]> {
    await this.load();
    const value = this.#storedV3 ? await this.#storage.get<T[] | { chunks: number }>(SAVES_KEY) : undefined;
    this.#savesChunks = value && !Array.isArray(value) ? value.chunks : 0;
    if (!value) {
      const v2 = await this.#storage.get<unknown>(V2_SAVES_KEY);
      return Array.isArray(v2) ? v2 as T[] : [];
    }
    if (Array.isArray(value)) return value;
    const keys = Array.from({ length: value.chunks }, (_, n) => `${SAVES_KEY}~${n}`);
    const chunks = await this.#getAll<string>(keys);
    return JSON.parse(keys.map((key) => need(chunks.get(key), key)).join("")) as T[];
  }

  /**
   * Stores `next` over `prev` (the document as loaded; null, or no blocks, for none stored): the
   * meta record, the editors' last `saves` if given (the newest last), and only the blocks that are
   * new or changed, in one transaction. Blocks `next` no longer has, and chunks a block (or the
   * saves) no longer needs, are deleted. A `next` over MAX_DOCUMENT_BYTES is refused, unless it is
   * no larger than `prev`: what is already stored can still be shrunk, or kept as it is. So is a
   * block over MAX_BLOCK_CHARS, unless it was stored so and doesn't grow, and a newest save over
   * MAX_LAST_SAVE_BYTES.
   */
  async save(prev: Pick<StoredDocument, "title" | "blocks"> | null, next: StoredDocument, saves?: unknown[]): Promise<void> {
    for (const block of next.blocks) {
      if (block.html.length <= MAX_BLOCK_CHARS) continue;
      const old = prev?.blocks.find((b) => b.id === block.id);
      if (!old || block.html.length > old.html.length) throw new DocumentLimitError("block_too_large", "A block is too large to save: it holds more than 10M characters.");
    }
    if (overBudget(next) && (!prev || documentBytes(next) > documentBytes(prev))) {
      throw new DocumentLimitError("document_too_large", "The document is too large to save: it would hold more than 24 MiB. Remove or shrink some content or images first.");
    }
    // The older saves were measured as they came.
    if (saves?.length && !fitsLastSave(saves.at(-1))) {
      throw new DocumentLimitError("save_too_large", "This save touches too many blocks at once to record: more than 4 MiB of them. Split it into smaller saves.");
    }
    try {
      const { revision, title, lastModified } = next;
      const order = next.blocks.map((b) => b.id);
      // Order chunks already stored are written again only for an order that changed.
      const kept = this.#storedV3 && this.#orderChunks > 0 && prev?.blocks.length === order.length && prev.blocks.every((b, i) => b.id === order[i]);
      const slices = kept ? [] : orderSlices(order);
      const orderChunks = kept ? this.#orderChunks : slices.length > 1 ? slices.length : 0;
      const meta: StoredMeta = { v: 3, revision, title, lastModified, legacyHash: this.#legacyHash, ...(orderChunks ? { orderChunks } : { order }) };
      const puts: Entry[] = [[META_KEY, meta, title.length + 128 + (orderChunks ? 0 : idChars(order))]];
      if (slices.length > 1) slices.forEach((ids, n) => puts.push([orderKey(n), ids, idChars(ids)]));
      const deletes: string[] = [];
      for (let n = orderChunks; n < this.#orderChunks; n++) deletes.push(orderKey(n));
      let savesChunks = this.#savesChunks;
      if (saves) {
        const json = JSON.stringify(saves);
        savesChunks = json.length > SAVES_CHARS ? Math.ceil(json.length / CHUNK_CHARS) : 0;
        puts.push([SAVES_KEY, savesChunks ? { chunks: savesChunks } : saves, savesChunks ? 16 : json.length]);
        for (let n = 0; n < savesChunks; n++) puts.push([`${SAVES_KEY}~${n}`, json.slice(n * CHUNK_CHARS, (n + 1) * CHUNK_CHARS), CHUNK_CHARS]);
        for (let n = savesChunks; n < this.#savesChunks; n++) deletes.push(`${SAVES_KEY}~${n}`);
      }
      const before = new Map(this.#storedV3 ? prev?.blocks.map((b) => [b.id, b]) : undefined);
      for (const block of next.blocks) {
        const old = before.get(block.id);
        before.delete(block.id);
        if (old && old.version === block.version && old.html === block.html) continue;
        puts.push(...blockEntries(block));
        for (let i = chunkCount(block.html), n = old ? chunkCount(old.html) : 0; i < n; i++) deletes.push(chunkKey(block.id, i));
      }
      for (const gone of before.values()) {
        deletes.push(blockKey(gone.id));
        for (let i = 0, n = chunkCount(gone.html); i < n; i++) deletes.push(chunkKey(gone.id, i));
      }
      const batches: Record<string, unknown>[] = [{}];
      let keys = 0, chars = 0;
      for (const [key, value, size] of puts) {
        if (keys && (keys === BATCH_KEYS || chars + size > BATCH_CHARS)) {
          batches.push({});
          keys = chars = 0;
        }
        batches.at(-1)![key] = value;
        keys++;
        chars += size;
      }
      this.#doc = Promise.resolve(next);
      const stale = this.#staleV3;
      // One transaction, so a document is never left half written: a failed batch rolls back the
      // batches before it. Stale v3 records go first; those written again are put back after.
      await this.#storage.transaction(async (txn) => {
        if (stale) {
          for (const prefix of [BLOCK_PREFIX, ORDER_PREFIX, SAVES_KEY]) {
            for (let doomed; (doomed = [...(await txn.list({ prefix, limit: BATCH_KEYS })).keys()]).length;) await txn.delete(doomed);
          }
        }
        const writes: Promise<unknown>[] = batches.map((batch) => txn.put(batch));
        for (let i = 0; i < deletes.length; i += BATCH_KEYS) writes.push(txn.delete(deletes.slice(i, i + BATCH_KEYS)));
        await Promise.all(writes);
      });
      this.#storedV3 = true;
      this.#staleV3 = false;
      this.#orderChunks = orderChunks;
      this.#savesChunks = savesChunks;
    } catch (error) {
      // Any failure, thrown or rejected, drops the cached copy.
      this.#doc = null;
      throw error;
    }
  }

  async #read(): Promise<StoredDocument | null> {
    const [meta, v2] = await Promise.all([this.#storage.get<StoredMeta>(META_KEY), this.#storage.get<StoredDocument>(V2_KEY)]);
    this.#legacyHash = v2 ? await hashOf(v2) : null;
    // v3 stands unless a `document:v2` other than the one it was stored from is there: then the
    // previous release saved after v3 was written, and its document is the newer one.
    const current = !!meta && (!v2 || meta.legacyHash === this.#legacyHash);
    this.#storedV3 = current;
    this.#staleV3 = !!meta && !current;
    this.#orderChunks = current ? meta.orderChunks ?? 0 : 0;
    return current ? this.#readBlocks(meta) : v2 ?? null;
  }

  async #readBlocks({ revision, title, order: inline, orderChunks, lastModified }: StoredMeta): Promise<StoredDocument> {
    let order = inline ?? [];
    if (orderChunks) {
      const keys = Array.from({ length: orderChunks }, (_, n) => orderKey(n));
      const slices = await this.#getAll<string[]>(keys);
      order = keys.flatMap((key) => need(slices.get(key), key));
    }
    const records = await this.#getAll<StoredBlockRecord>(order.map(blockKey));
    const chunked = order.flatMap((id) => {
      const n = records.get(blockKey(id))?.chunks ?? 0;
      return Array.from({ length: n }, (_, i) => chunkKey(id, i));
    });
    const chunks = chunked.length ? await this.#getAll<string>(chunked) : new Map<string, string>();
    const blocks = order.map((id): StoredBlock => {
      const { html, chunks: n, version } = need(records.get(blockKey(id)), blockKey(id));
      return { id, version, html: n ? Array.from({ length: n }, (_, i) => need(chunks.get(chunkKey(id, i)), chunkKey(id, i))).join("") : html };
    });
    return { revision, title, blocks, lastModified };
  }

  // Gets of at most BATCH_KEYS keys, issued together.
  async #getAll<T>(keys: string[]): Promise<Map<string, T>> {
    const gets: Promise<Map<string, T>>[] = [];
    for (let i = 0; i < keys.length; i += BATCH_KEYS) gets.push(this.#storage.get<T>(keys.slice(i, i + BATCH_KEYS)));
    return new Map((await Promise.all(gets)).flatMap((got) => [...got]));
  }
}

// The order in slices of at most ORDER_IDS ids and ORDER_CHARS characters: one for most documents.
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
  if (!n) return [[blockKey(id), { id, version, html } satisfies StoredBlockRecord, html.length + id.length]];
  const entries: Entry[] = [[blockKey(id), { id, version, html: "", chunks: n } satisfies StoredBlockRecord, id.length]];
  for (let i = 0; i < n; i++) {
    const chunk = html.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS);
    entries.push([chunkKey(id, i), chunk, chunk.length]);
  }
  return entries;
}
