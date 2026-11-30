import { createLogger } from "@gadgets/observability/logger";
import type { KvScannable } from "./kv";
import { requirePositiveInt } from "./positive-int";

/** Bytes per stored action-file chunk, well under Durable Object storage's 8 MB key-and-value limit. */
export const ACTION_FILE_CHUNK_BYTES = 1024 * 1024;

/** Bounded integrity metadata stored with a queued action instead of its file bytes. */
export type ActionFileReference = {
  /** Opaque handle for private Durable Object storage. */
  readonly handle: string;
  /** Exact file size in bytes. */
  readonly size: number;
  /** SHA-256 digest of the file bytes. */
  readonly digest: string;
};

/** Storage keys and byte limits for an action-file store. */
export type ActionFileStoreOptions = {
  /** Prefix for manifests and chunks. */
  readonly filePrefix: string;
  /** Disjoint prefix for allocation records and aggregate accounting. */
  readonly allocationPrefix: string;
  /** Maximum bytes in one file. */
  readonly maxFileBytes: number;
  /**
   * Maximum aggregate file bytes retained by this store, at least `maxFileBytes`. Identical bytes
   * count once, however many captures hold them.
   */
  readonly maxTotalBytes: number;
  /**
   * Every handle named by a record the user can still resolve: an action awaiting a decision, a
   * failed one awaiting its rejection, an applied one retained for revert. Given this, a capture
   * first deletes the files none of them names once they are older than `orphanGraceMs`, and a
   * refusal tells space the user can free from space that frees itself. Without it the store
   * deletes nothing unasked and takes every file for a live one.
   */
  readonly liveHandles?: () => Iterable<string>;
  /**
   * How long a file no live record names is kept. It must outlast the longest wait between a
   * capture beginning and its action's record landing. Defaults to one hour.
   */
  readonly orphanGraceMs?: number;
  /** Vendor id for log attribution. */
  readonly vendorId?: string;
};

/**
 * Why a store refused bytes:
 *
 * - `"pending-actions"`: files of records the user can resolve leave no room, so resolving some
 *   makes it.
 * - `"too-large"`: the file is over `maxFileBytes`, or the bytes asked of `ensureRoom()`, or the
 *   distinct files given to `ensureRoomFor()` together, are over `maxTotalBytes`, so they fit
 *   under no circumstances.
 * - `"unfinished-submissions"`: files no live record names hold the room. Those of captures still
 *   streaming free it when they end; the rest the sweep frees once they are older than
 *   `orphanGraceMs`.
 */
export type ActionFileLimitReason = "pending-actions" | "too-large" | "unfinished-submissions";

/** What a refusal measured, in bytes. */
export type ActionFileLimitDetails = {
  /** Why the bytes were refused. */
  readonly reason: ActionFileLimitReason;
  /** Bytes the store held, apart from what the refused capture had stored of itself. */
  readonly heldBytes: number;
  /** The held bytes that live records name: all of them for a store without `liveHandles`. */
  readonly liveBytes: number;
  /**
   * Bytes the refused capture or `ensureRoom()` call needed: for a streamed capture, all it had
   * read when it was refused.
   */
  readonly requestedBytes: number;
  /** The limit they would have passed: `maxFileBytes` for a single file, else `maxTotalBytes`. */
  readonly limitBytes: number;
};

/**
 * A capture or `ensureRoom()` call refused for a byte limit. Its message says which limit, what
 * holds the space, and what frees it, and is safe to show the agent.
 */
export class ActionFileLimitError extends Error implements ActionFileLimitDetails {
  readonly reason: ActionFileLimitReason;
  readonly heldBytes: number;
  readonly liveBytes: number;
  readonly requestedBytes: number;
  readonly limitBytes: number;

  /**
   * @param message Display-safe refusal.
   * @param details What the refusal measured.
   */
  constructor(message: string, details: ActionFileLimitDetails) {
    super(message);
    this.name = "ActionFileLimitError";
    this.reason = details.reason;
    this.heldBytes = details.heldBytes;
    this.liveBytes = details.liveBytes;
    this.requestedBytes = details.requestedBytes;
    this.limitBytes = details.limitBytes;
  }
}

/** Transactional Durable Object storage used by an action-file store. */
export type ActionFileStorage = {
  /** Synchronous KV storage for file records. */
  readonly kv: KvScannable;
  /** Runs file writes and accounting changes atomically. */
  transactionSync<T>(callback: () => T): T;
};

type ActionFileManifest = ActionFileReference & {
  version: 2;
  chunks: number;
  /** The content that holds the bytes. */
  content: string;
};

/** One capture's hold on a content. */
type ActionFileAllocation = {
  version: 2;
  content: string;
  /** When the capture began, which for a streamed capture is before its last chunk was stored. */
  createdAt: number;
};

/** Stored bytes, which count once however many allocations hold them. */
type ActionFileContent = {
  version: 2;
  size: number;
  chunks: number;
  /** How many allocations name this content. */
  holders: number;
  /** Present once the content is whole, which is when the digest index names it. */
  digest?: string;
};

/**
 * A version-1 file's allocation, which counted the bytes itself. Its chunks are keyed by its own
 * handle, which is where a content named by that handle keeps them.
 */
type Version1Allocation = { version: 1; size: number; chunks: number; createdAt: number };

const HANDLE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CORRUPTED = "The stored queued-action file is incomplete or corrupted.";
const OBSOLETE = "This queued action uses an obsolete file reference. Reject and resubmit it.";

/** Chunk keys carry four-digit indices, which sort in index order only up to this many chunks. */
const MAX_CHUNKS = 10_000;

const DEFAULT_ORPHAN_GRACE_MS = 60 * 60 * 1000;

const logger = createLogger<{ vendorId: string } & Omit<ActionFileLimitDetails, "reason"> & {
  reason: string;
}>({ component: "gatekeeper.action-files" });

/**
 * Stores queued-action files as bounded, integrity-checked Durable Object KV chunks.
 *
 * Each capture gets a handle of its own: a manifest under `filePrefix` and an allocation under
 * `allocationPrefix`, both naming a content. A content is the bytes, as 1 MiB chunks under
 * `filePrefix`, with a record under `allocationPrefix` that counts the allocations holding it and
 * feeds the aggregate `totalBytes` counter once, and a digest index entry there, through which a
 * capture of bytes already stored holds that content instead of storing them again. A content is
 * named by the handle whose capture stored it, and outlives that handle while another holds it.
 *
 * `capture()` writes all of a file's records in one transaction. `captureStream()` writes each
 * chunk with its content record and counter in one, and the manifest last, so a file is read only
 * once it is whole and joins the digest index only then; if the index already names those bytes,
 * the capture drops its own chunks and holds the stored content. A delete removes a handle's
 * records, and its content's with the last hold, in one transaction, so the store's own records
 * are trusted as consistent; storage that has been edited behind its back is outside its
 * guarantees.
 *
 * Only a record the user can resolve may keep a file. A store given `liveHandles` enforces that:
 * each capture first deletes the files no such record names, once they are too old to belong to a
 * submission still in flight. Every capture also recounts `totalBytes` from the contents, so the
 * counter cannot drift, and a refusal is an `ActionFileLimitError`, logged once.
 *
 * A version-1 file had no content: its allocation counted the bytes and its chunks were keyed by
 * its own handle. That is where a content named by the handle keeps them, so such a file is
 * brought to this layout in place, by its records alone, the first time the store sweeps or is
 * asked for it. Its handle, bytes and age are unchanged, and it becomes the content a later
 * capture of the same bytes holds.
 */
export class ActionFileStore {
  readonly #storage: ActionFileStorage;
  readonly #filePrefix: string;
  readonly #allocationPrefix: string;
  readonly #totalKey: string;
  readonly #maxFileBytes: number;
  readonly #maxTotalBytes: number;
  readonly #liveHandles: (() => Iterable<string>) | undefined;
  readonly #orphanGraceMs: number;
  readonly #logger: typeof logger;
  /**
   * Streamed captures this store is still writing, by when each last read bytes. Its sweep spares
   * one whatever its age, for as long as its bytes keep arriving.
   */
  readonly #streaming = new Map<string, number>();

  /**
   * Creates an action-file store.
   * @param storage Transactional Durable Object storage.
   * @param options Storage keys and byte limits.
   */
  constructor(storage: ActionFileStorage, options: ActionFileStoreOptions) {
    this.#storage = storage;
    this.#filePrefix = options.filePrefix;
    this.#allocationPrefix = options.allocationPrefix;
    this.#totalKey = `${this.#allocationPrefix}totalBytes`;
    this.#maxFileBytes = requirePositiveInt("maxFileBytes", options.maxFileBytes);
    if (this.#maxFileBytes > MAX_CHUNKS * ACTION_FILE_CHUNK_BYTES) {
      throw new Error(`maxFileBytes must be at most ${MAX_CHUNKS * ACTION_FILE_CHUNK_BYTES}.`);
    }
    this.#maxTotalBytes = requirePositiveInt("maxTotalBytes", options.maxTotalBytes);
    // A file the per-file limit admits must be able to fit, or its refusal could name no remedy.
    if (this.#maxFileBytes > this.#maxTotalBytes) {
      throw new Error(
        `maxFileBytes must be at most maxTotalBytes, got ${this.#maxFileBytes} and ` +
        `${this.#maxTotalBytes}.`);
    }
    this.#liveHandles = options.liveHandles;
    this.#orphanGraceMs = requirePositiveInt(
      "orphanGraceMs", options.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS);
    this.#logger = options.vendorId ? logger.with({ vendorId: options.vendorId }) : logger;
  }

  /**
   * Captures exact file bytes and returns bounded integrity metadata, after the sweep
   * `liveHandles` describes. Bytes the store already holds are not stored again and need no
   * room: the new handle holds them where they are.
   * @param bytes File bytes to retain.
   * @returns A reference suitable for a queued-action payload.
   * @throws ActionFileLimitError When the file passes a byte limit.
   */
  async capture(bytes: Uint8Array): Promise<ActionFileReference> {
    const size = bytes.byteLength;
    this.#refuseOver(size);
    this.#sweep();

    // WebCrypto snapshots its input synchronously, and each chunk is copied (`slice()` on a Node
    // Buffer would alias) before the await, so caller mutation afterwards cannot skew either.
    const digest = crypto.subtle.digest("SHA-256", bytes);
    const chunks: Uint8Array[] = [];
    for (let start = 0; start < size; start += ACTION_FILE_CHUNK_BYTES) {
      chunks.push(Uint8Array.from(bytes.subarray(start, start + ACTION_FILE_CHUNK_BYTES)));
    }
    const file: ActionFileReference = { handle: crypto.randomUUID(), size, digest: hex(await digest) };

    this.#storage.transactionSync(() => {
      let content = this.#share(file);
      if (content === undefined) {
        const total = this.#totalWith(size);
        content = file.handle;
        this.#storage.kv.put<ActionFileContent>(this.#contentKey(content), {
          version: 2, size, chunks: chunks.length, holders: 1, digest: file.digest,
        });
        this.#storage.kv.put(this.#digestKey(file.digest), content);
        chunks.forEach((chunk, index) => this.#storage.kv.put(this.#chunkKey(file.handle, index), chunk));
        this.#storage.kv.put(this.#totalKey, total);
      }
      this.#assign(file, content, chunks.length, Date.now());
    });
    return file;
  }

  /**
   * Captures a stream's bytes as they arrive, storing a chunk at a time. Beside the piece the stream
   * last gave, whose size is the stream's to choose, it holds one chunk of its own and a copy of the
   * rest of a piece that spills into the next chunk. A piece is copied when the capture reads it,
   * not when it is enqueued, so a producer must leave an enqueued piece unchanged until then or
   * enqueue a copy; with `highWaterMark: 0`, reusing a buffer in the next `pull()` is safe.
   * Until it resolves, the chunks stored so far count toward `maxTotalBytes` under an allocation
   * dated when the capture began, which `pruneUnreferenced()` may delete, failing the capture; the
   * sweep `liveHandles` describes runs first and spares a capture this store is still writing,
   * unless it has read nothing for `orphanGraceMs`: a source that stopped is not waited for.
   * That holds for bytes the store already has as well, since a stream's digest is known only at
   * its end: its own chunks need room until then, when they are deleted for the stored ones.
   * If the stream errors, gives more than `maxFileBytes` or anything but `Uint8Array` chunks, or
   * would take the store past `maxTotalBytes`, the capture fails and keeps nothing, and the stream
   * is cancelled without the failure waiting for the cancel to settle. Needs workerd's
   * `crypto.DigestStream`; without it, the capture rejects and leaves `content` unlocked.
   * @param content File bytes to retain.
   * @returns A reference suitable for a queued-action payload.
   * @throws ActionFileLimitError When the file passes a byte limit.
   */
  async captureStream(content: ReadableStream<Uint8Array>): Promise<ActionFileReference> {
    this.#sweep();
    const handle = crypto.randomUUID();
    const startedAt = Date.now();
    const digest = new crypto.DigestStream("SHA-256");
    const hashing = digest.getWriter();
    // Locked last, so a sweep or digest that cannot be set up leaves the source as it was given.
    const reader = content.getReader();
    this.#streaming.set(handle, startedAt);
    let size = 0;
    let chunks = 0;
    let chunk = new Uint8Array(ACTION_FILE_CHUNK_BYTES);
    let filled = 0;
    const store = async (bytes: Uint8Array): Promise<void> => {
      await hashing.write(bytes);
      this.#storeChunk(handle, startedAt, chunks++, bytes, size);
    };
    try {
      for (let read = await reader.read(); !read.done; read = await reader.read()) {
        const given: unknown = read.value;
        if (!(given instanceof Uint8Array)) {
          throw new TypeError("A queued-action file stream must give Uint8Array chunks.");
        }
        size += given.byteLength;
        this.#refuseOver(size, handle);
        // Bytes arrived, whether or not they yet fill a chunk to store.
        if (given.byteLength > 0) this.#streaming.set(handle, Date.now());
        // Copied into chunks of our own, and the rest of a piece that spills into the next chunk is
        // copied before the capture first yields, so a producer reusing the buffer cannot skew it.
        let piece = given;
        for (let offset = 0; offset < piece.byteLength;) {
          const taken = Math.min(ACTION_FILE_CHUNK_BYTES - filled, piece.byteLength - offset);
          chunk.set(piece.subarray(offset, offset + taken), filled);
          filled += taken;
          offset += taken;
          if (filled === ACTION_FILE_CHUNK_BYTES) {
            if (piece === given && offset < piece.byteLength) {
              piece = new Uint8Array(piece.subarray(offset));
              offset = 0;
            }
            await store(chunk);
            chunk = new Uint8Array(ACTION_FILE_CHUNK_BYTES);
            filled = 0;
          }
        }
      }
      // Storage clones a view's whole buffer, so the last chunk is copied to its own length.
      if (filled > 0) await store(chunk.slice(0, filled));
      await hashing.close();
      const file: ActionFileReference = { handle, size, digest: hex(await digest.digest) };
      this.#complete(file, startedAt, chunks);
      return file;
    } catch (error) {
      try {
        this.#delete(handle);
      } finally {
        // Started, not awaited, and even when cleanup fails: the producer's cancel may never
        // settle, and neither the refusal nor the freed chunks wait on it. A stream that failed by
        // itself refuses the cancel. The unfinished digest is left to be collected: aborting it
        // would reject its `digest` unheard.
        reader.cancel(error).catch(() => {});
      }
      throw error;
    } finally {
      this.#streaming.delete(handle);
      reader.releaseLock();
    }
  }

  /**
   * Reassembles a captured file after checking its manifest, chunks, size, and digest. It holds
   * every stored chunk and the reassembled file at once, about twice the file's size, so a large
   * file is read with `readStream()` instead.
   * @param file Stored file reference.
   * @returns The exact captured bytes.
   */
  async read(file: ActionFileReference): Promise<Uint8Array> {
    const manifest = this.#manifest(file);

    const entries = [...this.#storage.kv.list<unknown>({ prefix: this.#chunkPrefix(manifest.content) })]
      .toSorted(([left], [right]) => left.localeCompare(right));
    if (entries.length !== manifest.chunks) throw new Error(CORRUPTED);

    const bytes = new Uint8Array(manifest.size);
    let offset = 0;
    for (const [index, [key, chunk]] of entries.entries()) {
      const expectedSize = Math.min(ACTION_FILE_CHUNK_BYTES, manifest.size - offset);
      if (key !== this.#chunkKey(manifest.content, index) || !(chunk instanceof Uint8Array) ||
          chunk.byteLength !== expectedSize) {
        throw new Error(CORRUPTED);
      }
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (offset !== manifest.size ||
        hex(await crypto.subtle.digest("SHA-256", bytes)) !== manifest.digest) {
      throw new Error(CORRUPTED);
    }
    return bytes;
  }

  /**
   * Streams a captured file a stored chunk at a time, so it is never held whole, refusing first,
   * as `read()` does, a reference its manifest disagrees with or a chunk stored after the last its
   * manifest names. Each chunk's size is checked as it is read, and the whole file's digest before
   * the final chunk is given: a stream that errors gave an incomplete or corrupted file, and never
   * its final chunk, so a consumer that commits on the last byte, such as a resumable upload,
   * commits nothing. A chunk is read only when the consumer asks for one. Needs workerd's
   * `crypto.DigestStream`.
   * @param file Stored file reference.
   * @returns The exact captured bytes, streamed.
   */
  async readStream(file: ActionFileReference): Promise<ReadableStream<Uint8Array>> {
    const manifest = this.#manifest(file);
    const extra = this.#storage.kv.list({
      prefix: this.#chunkPrefix(manifest.content), limit: 1,
      ...manifest.chunks > 0 ? { startAfter: this.#chunkKey(manifest.content, manifest.chunks - 1) } : {},
    });
    if ([...extra].length > 0) throw new Error(CORRUPTED);

    const digest = new crypto.DigestStream("SHA-256");
    const hashing = digest.getWriter();
    let index = 0;
    return new ReadableStream<Uint8Array>({
      pull: async controller => {
        let chunk: Uint8Array | undefined;
        if (index < manifest.chunks) {
          const stored = this.#storage.kv.get<unknown>(this.#chunkKey(manifest.content, index));
          const expectedSize = Math.min(
            ACTION_FILE_CHUNK_BYTES, manifest.size - index * ACTION_FILE_CHUNK_BYTES);
          if (!(stored instanceof Uint8Array) || stored.byteLength !== expectedSize) {
            throw new Error(CORRUPTED);
          }
          chunk = stored;
          await hashing.write(chunk);
          index++;
          if (index < manifest.chunks) {
            controller.enqueue(chunk);
            return;
          }
        }
        await hashing.close();
        if (hex(await digest.digest) !== manifest.digest) throw new Error(CORRUPTED);
        if (chunk) controller.enqueue(chunk);
        controller.close();
      },
    }, { highWaterMark: 0 });
  }

  /**
   * Deletes a file: its handle's records, and its bytes unless another handle holds them, which
   * releases their aggregate allocation. Invalid references are ignored.
   * @param file File reference to delete, if present.
   */
  delete(file: ActionFileReference | undefined): void {
    if (validReference(file)) this.#delete(file.handle);
  }

  /**
   * Refuses, as a capture would and after the same sweep, unless `bytes` more fit now. It counts
   * every byte as new, so it is for bytes not yet in hand, such as streams to come; for whole
   * files use `ensureRoomFor()`. It reserves nothing: a capture that follows can still be refused.
   * @param bytes Bytes the captures to come need in all.
   * @throws ActionFileLimitError When they do not fit.
   */
  ensureRoom(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new RangeError(`bytes must be a non-negative safe integer, got ${bytes}.`);
    }
    this.#sweep();
    this.#totalWith(bytes);
  }

  /**
   * Refuses, as their captures would and after the same sweep, unless `files` all fit now. An
   * action of several files calls it before capturing the first, so one that cannot fit whole
   * captures nothing. Bytes the store already holds need no room, and bytes that recur among the
   * files need it once, as when they are captured. It reserves nothing: a capture that follows
   * can still be refused.
   * @param files The files the captures to come will be given.
   * @throws ActionFileLimitError When one passes `maxFileBytes`, or they do not all fit.
   */
  async ensureRoomFor(files: readonly Uint8Array[]): Promise<void> {
    const sizes = new Map<string, number>();
    for (const bytes of files) {
      this.#refuseOver(bytes.byteLength);
      sizes.set(hex(await crypto.subtle.digest("SHA-256", bytes)), bytes.byteLength);
    }
    // Files that could not all be held by an empty store are too large whatever is pending.
    const distinct = [...sizes.values()].reduce((total, size) => total + size, 0);
    if (distinct > this.#maxTotalBytes) throw this.#refusal(distinct, "total");
    this.#sweep();
    let needed = 0;
    for (const [digest, size] of sizes) {
      if (this.#stored({ digest, size }) === undefined) needed += size;
    }
    this.#totalWith(needed);
  }

  /**
   * Deletes old allocations not referenced by a live action or another consumer-owned resource,
   * a streamed capture still being written included. A store given `liveHandles` does this
   * before each capture and needs no call.
   * @param referencedHandles Handles that remain live.
   * @param createdBefore Delete unreferenced allocations created at or before this timestamp.
   */
  pruneUnreferenced(referencedHandles: ReadonlySet<string>, createdBefore: number): void {
    for (const handle of this.#unreferenced(referencedHandles, createdBefore)) this.#delete(handle);
  }

  /**
   * The captures this store is streaming whose bytes still arrive: one that has read nothing for
   * `orphanGraceMs` has a source that stopped, and is left to the sweep like any unnamed file.
   */
  #arriving(): string[] {
    const since = Date.now() - this.#orphanGraceMs;
    return [...this.#streaming].flatMap(([handle, storedAt]) => storedAt > since ? [handle] : []);
  }

  /**
   * The handles of allocations created at or before `createdBefore` that `referenced` lacks, or
   * none when nothing says which are referenced.
   */
  #unreferenced(referenced: ReadonlySet<string> | undefined, createdBefore: number): string[] {
    // Collected before any is deleted, so nothing is deleted under the live list iterator.
    const orphaned: string[] = [];
    for (const [handle, allocation] of this.#allocations()) {
      if (referenced && allocation.createdAt <= createdBefore && !referenced.has(handle)) {
        orphaned.push(handle);
      }
    }
    return orphaned;
  }

  /** Every well-formed allocation, by handle, version-1 files brought to this layout first. */
  *#allocations(): Iterable<[string, ActionFileAllocation]> {
    // Collected before any is rewritten, so nothing is written under the live list iterator.
    const stored = [...this.#storage.kv.list<unknown>({ prefix: this.#allocationPrefix })];
    for (const [key, value] of stored) {
      const handle = key.slice(this.#allocationPrefix.length);
      if (!HANDLE_PATTERN.test(handle)) continue;
      const allocation = version1Allocation(value) ? this.#upgrade(handle) : value;
      if (validAllocation(allocation)) yield [handle, allocation];
    }
  }

  /** Every well-formed content, by the handle that names it. */
  *#contents(): Iterable<[string, ActionFileContent]> {
    const prefix = this.#contentKey("");
    for (const [key, value] of this.#storage.kv.list<unknown>({ prefix })) {
      if (validContent(value)) yield [key.slice(prefix.length), value];
    }
  }

  /**
   * Deletes the files no live record names once they are past the grace, sparing the captures
   * whose bytes still arrive, and recounts the aggregate counter from what remains. Listing
   * the allocations brings every version-1 file to this layout, whether or not anything is deleted.
   */
  #sweep(): void {
    const spared = this.#liveHandles && new Set([...this.#liveHandles(), ...this.#arriving()]);
    const orphaned = this.#unreferenced(spared, Date.now() - this.#orphanGraceMs);
    for (const handle of orphaned) this.#delete(handle);
    this.#storage.kv.put(this.#totalKey, this.#recount());
  }

  /**
   * Brings a version-1 file to this layout: a content named by its handle, over the chunks already
   * keyed by it, held once by the handle's own allocation. When the store already holds a content
   * of the same bytes, the file holds that one instead and its own chunks are deleted, as a
   * streamed capture's are. A file with no whole manifest was a capture cut short, and becomes a
   * content without a digest, as a stream cut short leaves.
   * @returns The handle's allocation afterwards, which is unchanged unless it was version 1.
   */
  #upgrade(handle: string): unknown {
    return this.#storage.transactionSync(() => {
      const stored = this.#storage.kv.get<unknown>(this.#allocationKey(handle));
      if (!version1Allocation(stored)) return stored;
      const manifest = this.#storage.kv.get<unknown>(this.#manifestKey(handle));
      const whole = version1Manifest(manifest) && manifest.handle === handle &&
        manifest.size === stored.size && manifest.chunks === stored.chunks;
      const { size, chunks, createdAt } = stored;
      let content = handle;
      if (whole) {
        const file = { handle, size, digest: manifest.digest };
        const shared = this.#share(file);
        if (shared !== undefined) {
          this.#deleteChunks(handle, chunks);
          content = shared;
          // The file's own copy was counted, and is gone.
          const total = this.#storage.kv.get<unknown>(this.#totalKey);
          if (Number.isSafeInteger(total) && (total as number) >= 0) {
            this.#storage.kv.put(this.#totalKey, Math.max(0, (total as number) - size));
          }
        } else {
          this.#storage.kv.put(this.#digestKey(file.digest), handle);
        }
        this.#storage.kv.put<ActionFileManifest>(this.#manifestKey(handle), {
          ...file, version: 2, chunks, content,
        });
      }
      if (content === handle) {
        this.#storage.kv.put<ActionFileContent>(this.#contentKey(handle), {
          version: 2, size, chunks, holders: 1, ...(whole ? { digest: manifest.digest } : {}),
        });
      }
      const allocation: ActionFileAllocation = { version: 2, content, createdAt };
      this.#storage.kv.put(this.#allocationKey(handle), allocation);
      return allocation;
    });
  }

  /** The bytes the contents count, which is what the aggregate counter should hold. */
  #recount(): number {
    let total = 0;
    for (const [, content] of this.#contents()) total += content.size;
    return total;
  }

  /** The aggregate counter, recounted when what is stored cannot be one. */
  #held(): number {
    const total = this.#storage.kv.get<unknown>(this.#totalKey);
    return Number.isSafeInteger(total) && (total as number) >= 0 ? total as number : this.#recount();
  }

  /**
   * The refusal of `requestedBytes` that pass the `limit` on one file or on them all, which names
   * what holds the space and what frees it. A streamed capture is refused as the whole of what it
   * has read, `stream` being its handle: the chunks it stored so far are part of the request, not
   * of what the store held.
   */
  #refusal(requestedBytes: number, limit: "file" | "total", stream?: string): ActionFileLimitError {
    const limitBytes = limit === "file" ? this.#maxFileBytes : this.#maxTotalBytes;
    const live = this.#liveHandles && new Set(this.#liveHandles());
    // A content is live when any allocation holding it is. Otherwise it is being captured while
    // any holding it is still streaming, and else held until the sweep takes the last of them.
    const arriving = new Set(this.#arriving());
    const liveContents = new Set<string>();
    const capturing = new Set<string>();
    const freedAtByContent = new Map<string, number>();
    for (const [handle, allocation] of this.#allocations()) {
      if (!live || live.has(handle)) {
        liveContents.add(allocation.content);
      } else if (arriving.has(handle)) {
        capturing.add(allocation.content);
      } else {
        freedAtByContent.set(allocation.content, Math.max(
          freedAtByContent.get(allocation.content) ?? 0, allocation.createdAt + this.#orphanGraceMs));
      }
    }
    let heldBytes = 0;
    let liveBytes = 0;
    let capturingBytes = 0;
    let freedAt = Date.now();
    for (const [id, content] of this.#contents()) {
      if (id === stream) continue;
      heldBytes += content.size;
      if (liveContents.has(id)) liveBytes += content.size;
      else if (capturing.has(id)) capturingBytes += content.size;
      else freedAt = Math.max(freedAt, freedAtByContent.get(id) ?? 0);
    }
    const allowed = describeBytes(limitBytes);
    const requested = describeBytes(requestedBytes);
    let reason: ActionFileLimitReason;
    let message: string;
    // Whether the sweep alone makes the room: files still being captured are not its to take.
    let swept = false;
    if (requestedBytes > limitBytes) {
      reason = "too-large";
      message = limit === "file"
        ? `Cannot retain a queued-action file larger than ${limitBytes} bytes.`
        : `This action's files total ${requested}, more than the ${allowed} that queued actions ` +
          "may hold at once. Send fewer or smaller files in one action.";
    } else if (liveBytes + requestedBytes > limitBytes) {
      reason = "pending-actions";
      message = `Files of pending actions hold ${describeBytes(liveBytes)} of the ${allowed} that ` +
        `queued actions may hold, so ${requested} more does not fit. Approve or reject pending ` +
        "actions that carry files, then try again.";
    } else if (liveBytes + capturingBytes + requestedBytes > limitBytes) {
      reason = "unfinished-submissions";
      message = `Files still being captured hold ${describeBytes(capturingBytes)} of the ${allowed} ` +
        `that queued actions may hold, so ${requested} more does not fit. Try again once those ` +
        "submissions have finished.";
    } else {
      reason = "unfinished-submissions";
      swept = true;
      message = `Files that no pending action names hold ` +
        `${describeBytes(heldBytes - liveBytes - capturingBytes)} of the ${allowed} that queued ` +
        `actions may hold, so ${requested} more does not fit. Unless an action comes to name ` +
        `them, that space is released by ${new Date(freedAt).toISOString()}; try again then.`;
    }
    const details = { reason, heldBytes, liveBytes, requestedBytes, limitBytes };
    // Space only the sweep can free should never be what refuses a file: something captured and
    // let go without deleting. Any other refusal ends with what the user or another capture does.
    if (swept) {
      this.#logger.error("unfinished submissions hold the room a queued-action file needed", {
        event: "action-files.refused", ...details,
      });
    } else {
      this.#logger.warn("refused a queued-action file", { event: "action-files.refused", ...details });
    }
    return new ActionFileLimitError(message, details);
  }

  #manifestKey(handle: string): string {
    return `${this.#filePrefix}${handle}:manifest`;
  }

  #allocationKey(handle: string): string {
    return `${this.#allocationPrefix}${handle}`;
  }

  #contentKey(content: string): string {
    return `${this.#allocationPrefix}content:${content}`;
  }

  #digestKey(digest: string): string {
    return `${this.#allocationPrefix}digest:${digest}`;
  }

  #chunkPrefix(content: string): string {
    return `${this.#filePrefix}${content}:chunk:`;
  }

  #chunkKey(content: string, index: number): string {
    return `${this.#chunkPrefix(content)}${String(index).padStart(4, "0")}`;
  }

  /** Refuses a file over the per-file limit: a streamed capture's, by its handle, at any length. */
  #refuseOver(size: number, stream?: string): void {
    if (size > this.#maxFileBytes) throw this.#refusal(size, "file", stream);
  }

  /**
   * The aggregate counter once `size` more bytes count, refusing what would pass the limit. For
   * the next chunk of a streamed capture, `stream` is its handle and all it has read, which is
   * what it is refused as: more than it has stored, when a piece is larger than a chunk.
   */
  #totalWith(size: number, stream?: { handle: string; read: number }): number {
    const total = this.#held() + size;
    if (total > this.#maxTotalBytes) throw this.#refusal(stream?.read ?? size, "total", stream?.handle);
    return total;
  }

  /** The manifest of a whole capture, which `file` must agree with. */
  #manifest(file: ActionFileReference): ActionFileManifest {
    if (!validReference(file)) throw new Error(OBSOLETE);
    this.#upgrade(file.handle);
    const manifest = this.#storage.kv.get<unknown>(this.#manifestKey(file.handle));
    if (!validManifest(manifest) || manifest.handle !== file.handle ||
        manifest.size !== file.size || manifest.digest !== file.digest) {
      throw new Error(CORRUPTED);
    }
    return manifest;
  }

  /** The whole content that has these bytes, when one is stored. */
  #stored(file: Pick<ActionFileReference, "digest" | "size">):
      { id: string; content: ActionFileContent } | undefined {
    const id = this.#storage.kv.get<unknown>(this.#digestKey(file.digest));
    if (typeof id !== "string") return undefined;
    const content = this.#storage.kv.get<unknown>(this.#contentKey(id));
    return validContent(content) && content.digest === file.digest && content.size === file.size
      ? { id, content } : undefined;
  }

  /**
   * Takes a hold on the whole content that has `file`'s bytes, when one is stored.
   * @returns The content, or `undefined` when the bytes are yet to be stored.
   */
  #share(file: ActionFileReference): string | undefined {
    const stored = this.#stored(file);
    if (!stored) return undefined;
    this.#storage.kv.put<ActionFileContent>(this.#contentKey(stored.id), {
      ...stored.content, holders: stored.content.holders + 1,
    });
    return stored.id;
  }

  /** Makes `file` readable: its handle's allocation and manifest over a whole `content` it holds. */
  #assign(file: ActionFileReference, content: string, chunks: number, createdAt: number): void {
    this.#storage.kv.put<ActionFileAllocation>(this.#allocationKey(file.handle), {
      version: 2, content, createdAt,
    });
    this.#storage.kv.put<ActionFileManifest>(this.#manifestKey(file.handle), {
      ...file, version: 2, chunks, content,
    });
  }

  /**
   * The content a streamed capture has written so far under its own handle, which has `chunks`
   * chunks of `size` bytes in all, or a new one for a capture that has written none.
   */
  #streamed(handle: string, chunks: number, size: number): ActionFileContent {
    if (chunks === 0) return { version: 2, size: 0, chunks: 0, holders: 1 };
    const content = this.#storage.kv.get<unknown>(this.#contentKey(handle));
    if (content === undefined) {
      throw new Error("The queued-action file was deleted while it was being captured.");
    }
    if (!validContent(content) || content.chunks !== chunks || content.size !== size) {
      throw new Error(CORRUPTED);
    }
    return content;
  }

  /**
   * Stores chunk `index` of a streamed capture, whose earlier chunks are all whole, and counts it.
   * `read` is every byte the capture has read, this chunk and what is yet to be stored included.
   */
  #storeChunk(handle: string, startedAt: number, index: number, chunk: Uint8Array, read: number): void {
    this.#storage.transactionSync(() => {
      const content = this.#streamed(handle, index, index * ACTION_FILE_CHUNK_BYTES);
      const total = this.#totalWith(chunk.byteLength, { handle, read });
      if (index === 0) {
        this.#storage.kv.put<ActionFileAllocation>(this.#allocationKey(handle), {
          version: 2, content: handle, createdAt: startedAt,
        });
      }
      this.#storage.kv.put<ActionFileContent>(this.#contentKey(handle), {
        ...content, size: content.size + chunk.byteLength, chunks: index + 1,
      });
      this.#storage.kv.put(this.#chunkKey(handle, index), chunk);
      this.#storage.kv.put(this.#totalKey, total);
    });
  }

  /**
   * Completes a streamed capture of `chunks` stored chunks. Bytes the store already has are held
   * where they are, and the copy this capture wrote is deleted and stops counting.
   */
  #complete(file: ActionFileReference, startedAt: number, chunks: number): void {
    this.#storage.transactionSync(() => {
      const own = this.#streamed(file.handle, chunks, file.size);
      let content = this.#share(file);
      if (content === undefined) {
        content = file.handle;
        this.#storage.kv.put<ActionFileContent>(this.#contentKey(content), {
          ...own, digest: file.digest,
        });
        this.#storage.kv.put(this.#digestKey(file.digest), content);
      } else {
        this.#release(file.handle);
      }
      this.#assign(file, content, chunks, startedAt);
    });
  }

  #delete(handle: string): void {
    this.#storage.transactionSync(() => {
      const allocation = this.#upgrade(handle);
      this.#storage.kv.delete(this.#manifestKey(handle));
      this.#storage.kv.delete(this.#allocationKey(handle));
      // A handle with no allocation holds nothing. Chunks keyed by it may be a content that
      // another handle still holds, so they are not looked for.
      if (validAllocation(allocation)) this.#release(allocation.content);
    });
  }

  /** Gives up one hold on a content, deleting its bytes and uncounting them with the last. */
  #release(id: string): void {
    const content = this.#storage.kv.get<unknown>(this.#contentKey(id));
    if (validContent(content) && content.holders > 1) {
      this.#storage.kv.put<ActionFileContent>(this.#contentKey(id), {
        ...content, holders: content.holders - 1,
      });
      return;
    }
    this.#deleteChunks(id, validContent(content) ? content.chunks : 0);
    this.#storage.kv.delete(this.#contentKey(id));
    if (!validContent(content)) return;
    if (content.digest !== undefined &&
        this.#storage.kv.get<unknown>(this.#digestKey(content.digest)) === id) {
      this.#storage.kv.delete(this.#digestKey(content.digest));
    }
    // The content record is the accounting unit: without one, nothing was ever counted. A
    // counter that is already invalid is left for the next capture to recount.
    const total = this.#storage.kv.get<unknown>(this.#totalKey);
    if (Number.isSafeInteger(total) && (total as number) >= 0) {
      this.#storage.kv.put(this.#totalKey, Math.max(0, (total as number) - content.size));
    }
  }

  /**
   * Deletes the chunks keyed under `id`, of which the store counted `counted`. Those go by key,
   * a capture cut short included, so a large file is not read back to be deleted. The scan then
   * reads only chunks it did not count, which exist only in storage edited behind the store's
   * back, and takes them all from a damaged record claiming more chunks than the key format holds.
   */
  #deleteChunks(id: string, counted: number): void {
    if (counted <= MAX_CHUNKS) {
      for (let index = 0; index < counted; index++) {
        this.#storage.kv.delete(this.#chunkKey(id, index));
      }
    }
    for (const [key] of this.#storage.kv.list({ prefix: this.#chunkPrefix(id) })) {
      this.#storage.kv.delete(key);
    }
  }
}

function validReference(value: unknown): value is ActionFileReference {
  if (!value || typeof value !== "object") return false;
  const file = value as Record<string, unknown>;
  return typeof file.handle === "string" && HANDLE_PATTERN.test(file.handle) &&
    Number.isSafeInteger(file.size) && (file.size as number) >= 0 &&
    typeof file.digest === "string" && /^[0-9a-f]{64}$/.test(file.digest);
}

function validChunkCount(record: { size: number; chunks: unknown }): boolean {
  return record.chunks === Math.ceil(record.size / ACTION_FILE_CHUNK_BYTES);
}

function validContentId(value: unknown): value is string {
  return typeof value === "string" && HANDLE_PATTERN.test(value);
}

function validManifest(value: unknown): value is ActionFileManifest {
  if (!validReference(value)) return false;
  const manifest = value as ActionFileManifest;
  return manifest.version === 2 && validChunkCount(manifest) && validContentId(manifest.content);
}

function validAllocation(value: unknown): value is ActionFileAllocation {
  if (!value || typeof value !== "object") return false;
  const allocation = value as ActionFileAllocation;
  return allocation.version === 2 && validContentId(allocation.content) &&
    Number.isSafeInteger(allocation.createdAt) && allocation.createdAt >= 0;
}

function validContent(value: unknown): value is ActionFileContent {
  if (!value || typeof value !== "object") return false;
  const content = value as ActionFileContent;
  return content.version === 2 &&
    Number.isSafeInteger(content.size) && content.size >= 0 && validChunkCount(content) &&
    Number.isSafeInteger(content.holders) && content.holders >= 1 &&
    (content.digest === undefined || /^[0-9a-f]{64}$/.test(content.digest));
}

function version1Allocation(value: unknown): value is Version1Allocation {
  if (!value || typeof value !== "object") return false;
  const allocation = value as Version1Allocation;
  return allocation.version === 1 &&
    Number.isSafeInteger(allocation.size) && allocation.size >= 0 && validChunkCount(allocation) &&
    Number.isSafeInteger(allocation.createdAt) && allocation.createdAt >= 0;
}

function version1Manifest(value: unknown): value is ActionFileReference & { version: 1; chunks: number } {
  return validReference(value) && (value as { version?: unknown }).version === 1 &&
    validChunkCount(value as ActionFileReference & { chunks: unknown });
}

/** A byte count in the largest binary unit that keeps it at least one. */
function describeBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KiB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function hex(digest: ArrayBuffer): string {
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
