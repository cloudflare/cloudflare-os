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
  /** Maximum aggregate file bytes retained by this store, at least `maxFileBytes`. */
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
 * - `"too-large"`: the file is over `maxFileBytes`, or the bytes asked of `ensureRoom()` are over
 *   `maxTotalBytes`, so they fit under no circumstances.
 * - `"unfinished-submissions"`: files no live record names hold the room, and the sweep frees it
 *   once they are older than `orphanGraceMs`.
 */
export type ActionFileLimitReason = "pending-actions" | "too-large" | "unfinished-submissions";

/** What a refusal measured, in bytes. */
export type ActionFileLimitDetails = {
  /** Why the bytes were refused. */
  readonly reason: ActionFileLimitReason;
  /** Bytes the store held. */
  readonly heldBytes: number;
  /** The held bytes that live records name: all of them for a store without `liveHandles`. */
  readonly liveBytes: number;
  /** Bytes the refused capture or `ensureRoom()` call needed. */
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
  version: 1;
  chunks: number;
};

type ActionFileAllocation = {
  version: 1;
  size: number;
  chunks: number;
  /** When the capture began, which for a streamed capture is before its last chunk was stored. */
  createdAt: number;
};

const HANDLE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CORRUPTED = "The stored queued-action file is incomplete or corrupted.";

/** Chunk keys carry four-digit indices, which sort in index order only up to this many chunks. */
const MAX_CHUNKS = 10_000;

const DEFAULT_ORPHAN_GRACE_MS = 60 * 60 * 1000;

const logger = createLogger<{ vendorId: string } & Omit<ActionFileLimitDetails, "reason"> & {
  reason: string;
}>({ component: "gatekeeper.action-files" });

/**
 * Stores queued-action files as bounded, integrity-checked Durable Object KV chunks.
 *
 * Each file is a manifest plus 1 MiB chunks under `filePrefix`, and an allocation record under
 * `allocationPrefix` that feeds the aggregate `totalBytes` counter. `capture()` writes all of them
 * in one transaction. `captureStream()` writes each chunk with its allocation and counter in one,
 * and the manifest last, so a file is read only once it is whole. A delete removes them in one
 * transaction, so the store's own records are trusted as consistent; storage that has been edited
 * behind its back is outside its guarantees.
 *
 * Only a record the user can resolve may keep a file. A store given `liveHandles` enforces that:
 * each capture first deletes the files no such record names, once they are too old to belong to a
 * submission still in flight. Every capture also recounts `totalBytes` from the allocations, so
 * the counter cannot drift, and a refusal is an `ActionFileLimitError`, logged once.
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
  /** Streamed captures this store is still writing, which its own sweep spares whatever their age. */
  readonly #streaming = new Set<string>();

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
   * `liveHandles` describes.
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
      const total = this.#totalWith(size);
      this.#storage.kv.put<ActionFileAllocation>(this.#allocationKey(file.handle), {
        version: 1, size, chunks: chunks.length, createdAt: Date.now(),
      });
      this.#storage.kv.put<ActionFileManifest>(this.#manifestKey(file.handle), {
        ...file, version: 1, chunks: chunks.length,
      });
      chunks.forEach((chunk, index) => this.#storage.kv.put(this.#chunkKey(file.handle, index), chunk));
      this.#storage.kv.put(this.#totalKey, total);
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
   * sweep `liveHandles` describes runs first and spares a capture this store is still writing.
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
    this.#streaming.add(handle);
    let size = 0;
    let chunks = 0;
    let chunk = new Uint8Array(ACTION_FILE_CHUNK_BYTES);
    let filled = 0;
    const store = async (bytes: Uint8Array): Promise<void> => {
      await hashing.write(bytes);
      this.#storeChunk(handle, startedAt, chunks++, bytes);
    };
    try {
      for (let read = await reader.read(); !read.done; read = await reader.read()) {
        const given: unknown = read.value;
        if (!(given instanceof Uint8Array)) {
          throw new TypeError("A queued-action file stream must give Uint8Array chunks.");
        }
        size += given.byteLength;
        this.#refuseOver(size);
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
      this.#storeManifest(file, startedAt, chunks);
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

    const entries = [...this.#storage.kv.list<unknown>({ prefix: this.#chunkPrefix(file.handle) })]
      .toSorted(([left], [right]) => left.localeCompare(right));
    if (entries.length !== manifest.chunks) throw new Error(CORRUPTED);

    const bytes = new Uint8Array(manifest.size);
    let offset = 0;
    for (const [index, [key, chunk]] of entries.entries()) {
      const expectedSize = Math.min(ACTION_FILE_CHUNK_BYTES, manifest.size - offset);
      if (key !== this.#chunkKey(file.handle, index) || !(chunk instanceof Uint8Array) ||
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
      prefix: this.#chunkPrefix(file.handle), limit: 1,
      ...manifest.chunks > 0 ? { startAfter: this.#chunkKey(file.handle, manifest.chunks - 1) } : {},
    });
    if ([...extra].length > 0) throw new Error(CORRUPTED);

    const digest = new crypto.DigestStream("SHA-256");
    const hashing = digest.getWriter();
    let index = 0;
    return new ReadableStream<Uint8Array>({
      pull: async controller => {
        let chunk: Uint8Array | undefined;
        if (index < manifest.chunks) {
          const stored = this.#storage.kv.get<unknown>(this.#chunkKey(manifest.handle, index));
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
   * Deletes a file's chunks and releases its aggregate allocation. Invalid references are ignored.
   * @param file File reference to delete, if present.
   */
  delete(file: ActionFileReference | undefined): void {
    if (validReference(file)) this.#delete(file.handle);
  }

  /**
   * Refuses, as a capture would and after the same sweep, unless `bytes` more fit now. An action of
   * several files calls it with their total before capturing the first, so one that cannot fit
   * whole captures nothing. It reserves nothing: a capture that follows can still be refused.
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
   * Deletes old allocations not referenced by a live action or another consumer-owned resource,
   * a streamed capture still being written included. A store given `liveHandles` does this
   * before each capture and needs no call.
   * @param referencedHandles Handles that remain live.
   * @param createdBefore Delete unreferenced allocations created at or before this timestamp.
   */
  pruneUnreferenced(referencedHandles: ReadonlySet<string>, createdBefore: number): void {
    for (const handle of this.#unreferenced(referencedHandles, createdBefore)) this.#delete(handle);
  }

  /** The handles of allocations created at or before `createdBefore` that `referenced` lacks. */
  #unreferenced(referenced: ReadonlySet<string>, createdBefore: number): string[] {
    // Collected before any is deleted, so nothing is deleted under the live list iterator.
    const orphaned: string[] = [];
    for (const [handle, allocation] of this.#allocations()) {
      if (allocation.createdAt <= createdBefore && !referenced.has(handle)) orphaned.push(handle);
    }
    return orphaned;
  }

  /** Every well-formed allocation, by handle. */
  *#allocations(): Iterable<[string, ActionFileAllocation]> {
    for (const [key, value] of this.#storage.kv.list<unknown>({ prefix: this.#allocationPrefix })) {
      const handle = key.slice(this.#allocationPrefix.length);
      if (HANDLE_PATTERN.test(handle) && validAllocation(value)) yield [handle, value];
    }
  }

  /**
   * Deletes the files no live record names once they are past the grace, sparing the captures
   * this store is still streaming, and recounts the aggregate counter from what remains.
   */
  #sweep(): void {
    if (this.#liveHandles) {
      const spared = new Set([...this.#liveHandles(), ...this.#streaming]);
      const orphaned = this.#unreferenced(spared, Date.now() - this.#orphanGraceMs);
      for (const handle of orphaned) this.#delete(handle);
    }
    this.#storage.kv.put(this.#totalKey, this.#recount());
  }

  /** The bytes the allocations count, which is what the aggregate counter should hold. */
  #recount(): number {
    let total = 0;
    for (const [, allocation] of this.#allocations()) total += allocation.size;
    return total;
  }

  /** The aggregate counter, recounted when what is stored cannot be one. */
  #held(): number {
    const total = this.#storage.kv.get<unknown>(this.#totalKey);
    return Number.isSafeInteger(total) && (total as number) >= 0 ? total as number : this.#recount();
  }

  /**
   * The refusal of `requestedBytes` that pass the `limit` on one file or on them all, which names
   * what holds the space and what frees it.
   */
  #refusal(requestedBytes: number, limit: "file" | "total"): ActionFileLimitError {
    const limitBytes = limit === "file" ? this.#maxFileBytes : this.#maxTotalBytes;
    const live = this.#liveHandles && new Set(this.#liveHandles());
    const now = Date.now();
    let heldBytes = 0;
    let liveBytes = 0;
    let freedAt = now;
    for (const [handle, allocation] of this.#allocations()) {
      heldBytes += allocation.size;
      if (!live || live.has(handle)) {
        liveBytes += allocation.size;
      } else {
        // A capture still streaming is dated from now: the sweep spares it until it ends.
        const createdAt = this.#streaming.has(handle) ? now : allocation.createdAt;
        freedAt = Math.max(freedAt, createdAt + this.#orphanGraceMs);
      }
    }
    const allowed = describeBytes(limitBytes);
    const requested = describeBytes(requestedBytes);
    let reason: ActionFileLimitReason;
    let message: string;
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
    } else {
      reason = "unfinished-submissions";
      message = `Files of submissions that did not finish hold ` +
        `${describeBytes(heldBytes - liveBytes)} of the ${allowed} that queued actions may hold, ` +
        `so ${requested} more does not fit. That space is released by ` +
        `${new Date(freedAt).toISOString()}; try again then.`;
    }
    const details = { reason, heldBytes, liveBytes, requestedBytes, limitBytes };
    // Space only the sweep can free should never be what refuses a file: something captured and
    // let go without deleting. The other two are the user's to resolve.
    if (reason === "unfinished-submissions") {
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

  #chunkPrefix(handle: string): string {
    return `${this.#filePrefix}${handle}:chunk:`;
  }

  #chunkKey(handle: string, index: number): string {
    return `${this.#chunkPrefix(handle)}${String(index).padStart(4, "0")}`;
  }

  #refuseOver(size: number): void {
    if (size > this.#maxFileBytes) throw this.#refusal(size, "file");
  }

  /** The aggregate counter once `size` more bytes count, refusing what would pass the limit. */
  #totalWith(size: number): number {
    const total = this.#held() + size;
    if (total > this.#maxTotalBytes) throw this.#refusal(size, "total");
    return total;
  }

  /** The manifest of a whole capture, which `file` must agree with. */
  #manifest(file: ActionFileReference): ActionFileManifest {
    if (!validReference(file)) {
      throw new Error(
        "This queued action uses an obsolete file reference. Reject and resubmit it.");
    }
    const manifest = this.#storage.kv.get<unknown>(this.#manifestKey(file.handle));
    if (!validManifest(manifest) || manifest.handle !== file.handle ||
        manifest.size !== file.size || manifest.digest !== file.digest) {
      throw new Error(CORRUPTED);
    }
    return manifest;
  }

  /**
   * The allocation a streamed capture begun at `startedAt` has written so far, which has `chunks`
   * chunks of `size` bytes in all, or a new one for a capture that has written none.
   */
  #captured(handle: string, startedAt: number, chunks: number, size: number): ActionFileAllocation {
    if (chunks === 0) return { version: 1, size: 0, chunks: 0, createdAt: startedAt };
    const allocation = this.#storage.kv.get<unknown>(this.#allocationKey(handle));
    if (allocation === undefined) {
      throw new Error("The queued-action file was deleted while it was being captured.");
    }
    if (!validAllocation(allocation) || allocation.chunks !== chunks || allocation.size !== size) {
      throw new Error(CORRUPTED);
    }
    return allocation;
  }

  /** Stores chunk `index` of a streamed capture, whose earlier chunks are all whole, and counts it. */
  #storeChunk(handle: string, startedAt: number, index: number, chunk: Uint8Array): void {
    this.#storage.transactionSync(() => {
      const allocation = this.#captured(handle, startedAt, index, index * ACTION_FILE_CHUNK_BYTES);
      const total = this.#totalWith(chunk.byteLength);
      this.#storage.kv.put<ActionFileAllocation>(this.#allocationKey(handle), {
        ...allocation, size: allocation.size + chunk.byteLength, chunks: index + 1,
      });
      this.#storage.kv.put(this.#chunkKey(handle, index), chunk);
      this.#storage.kv.put(this.#totalKey, total);
    });
  }

  /** Completes a streamed capture of `chunks` stored chunks, which an empty file starts as well. */
  #storeManifest(file: ActionFileReference, startedAt: number, chunks: number): void {
    this.#storage.transactionSync(() => {
      const allocation = this.#captured(file.handle, startedAt, chunks, file.size);
      if (chunks === 0) {
        this.#storage.kv.put(this.#totalKey, this.#totalWith(0));
        this.#storage.kv.put<ActionFileAllocation>(this.#allocationKey(file.handle), allocation);
      }
      this.#storage.kv.put<ActionFileManifest>(this.#manifestKey(file.handle), {
        ...file, version: 1, chunks,
      });
    });
  }

  #delete(handle: string): void {
    this.#storage.transactionSync(() => {
      const allocation = this.#storage.kv.get<unknown>(this.#allocationKey(handle));
      // An allocation counts every chunk the store has written, a capture cut short included, so
      // those go by key and a large file is not read back to be deleted. The scan then reads only
      // chunks it does not count, which exist only in storage edited behind the store's back, and
      // takes them all from a damaged allocation claiming more chunks than the key format holds.
      if (validAllocation(allocation) && allocation.chunks <= MAX_CHUNKS) {
        for (let index = 0; index < allocation.chunks; index++) {
          this.#storage.kv.delete(this.#chunkKey(handle, index));
        }
      }
      for (const [key] of this.#storage.kv.list({ prefix: this.#chunkPrefix(handle) })) {
        this.#storage.kv.delete(key);
      }
      this.#storage.kv.delete(this.#manifestKey(handle));
      this.#storage.kv.delete(this.#allocationKey(handle));

      // The allocation record is the accounting unit: without one, nothing was ever counted. A
      // counter that is already invalid is left for the next capture to recount.
      const total = this.#storage.kv.get<unknown>(this.#totalKey);
      if (validAllocation(allocation) && Number.isSafeInteger(total) && (total as number) >= 0) {
        this.#storage.kv.put(this.#totalKey, Math.max(0, (total as number) - allocation.size));
      }
    });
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

function validManifest(value: unknown): value is ActionFileManifest {
  if (!validReference(value)) return false;
  const manifest = value as ActionFileManifest;
  return manifest.version === 1 && validChunkCount(manifest);
}

function validAllocation(value: unknown): value is ActionFileAllocation {
  if (!value || typeof value !== "object") return false;
  const allocation = value as ActionFileAllocation;
  return allocation.version === 1 &&
    Number.isSafeInteger(allocation.size) && allocation.size >= 0 && validChunkCount(allocation) &&
    Number.isSafeInteger(allocation.createdAt) && allocation.createdAt >= 0;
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
