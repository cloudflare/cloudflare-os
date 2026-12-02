import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTION_FILE_CHUNK_BYTES,
  ActionFileLimitError,
  ActionFileStore,
  type ActionFileReference,
  type ActionFileStoreOptions,
} from "../../src/action-files";
import { expectActionFilesQuiescent } from "../action-files-quiescence";

// Streaming needs workerd's `crypto.DigestStream`, and a capture that fails part-way leans on real
// storage rolling back a throwing `transactionSync`, which the Node fake does not model.

const CHUNK = ACTION_FILE_CHUNK_BYTES;
const GRACE = 60_000;
const TOTAL_KEY = "test:allocation:totalBytes";

const OPTIONS: ActionFileStoreOptions = {
  filePrefix: "test:file:",
  allocationPrefix: "test:allocation:",
  maxFileBytes: 3 * CHUNK,
  maxTotalBytes: 6 * CHUNK,
};

let stores = 0;

/** Runs `body` against a store over a fresh Durable Object's own storage. */
function withStore<R>(
  body: (store: ActionFileStore, storage: DurableObjectStorage) => Promise<R>,
  overrides: Partial<ActionFileStoreOptions> = {},
): Promise<R> {
  const host = env.STORAGE_HOST.getByName(`action-files-${stores++}`);
  return runInDurableObject(host, (_instance, state) =>
    body(new ActionFileStore(state.storage, { ...OPTIONS, ...overrides }), state.storage));
}

function bytes(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => index % 251);
}

// `toEqual` walks a typed array element by element, which is too slow for multi-MiB inputs.
function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

/**
 * `input` as a stream of `pieceBytes`-sized pieces. It queues nothing ahead, so `onPull` runs only
 * once the capture has dealt with every piece before and asks for the next.
 */
function source(
  input: Uint8Array, pieceBytes: number,
  hooks: { onPull?: (piece: number) => void; cancelled?: unknown[] } = {},
): ReadableStream<Uint8Array> {
  let offset = 0;
  let piece = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      hooks.onPull?.(piece++);
      if (offset >= input.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(input.slice(offset, offset + pieceBytes));
      offset += pieceBytes;
    },
    cancel(reason) {
      hooks.cancelled?.push(reason);
    },
  }, { highWaterMark: 0 });
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Reads `stream` until it ends or errors, returning what it gave before that. */
async function readUntilError(
  stream: ReadableStream<Uint8Array>,
): Promise<{ given: number; error?: unknown }> {
  const reader = stream.getReader();
  let given = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { given };
      given += value.byteLength;
    }
  } catch (error) {
    return { given, error };
  }
}

/** Every key the store holds, other than its aggregate counter. */
function fileKeys(storage: DurableObjectStorage): string[] {
  return [...storage.kv.list({ prefix: "test:" })].map(([key]) => key).filter(key => key !== TOTAL_KEY);
}

function chunkKey(file: ActionFileReference, index: number): string {
  return `test:file:${file.handle}:chunk:${String(index).padStart(4, "0")}`;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ActionFileStore streams", () => {
  it.each([
    ["empty", 0, 1],
    ["one-piece", 17, 17],
    ["chunk-straddling", 2 * CHUNK + 17, 700_000],
  ])("captures a %s stream as capture() would, and reads it back either way", async (_name, length, piece) => {
    await withStore(async store => {
      const input = bytes(length);

      const streamed = await store.captureStream(source(input, piece));
      const whole = await store.capture(input);

      expect(streamed.size).toBe(length);
      expect(streamed.digest).toBe(whole.digest);
      expect(bytesEqual(await drain(await store.readStream(streamed)), input)).toBe(true);
      expect(bytesEqual(await store.read(streamed), input)).toBe(true);
      expect(bytesEqual(await drain(await store.readStream(whole)), input)).toBe(true);
    });
  });

  it("keeps a piece's bytes as given though its producer reuses the buffer mid-capture", async () => {
    const host = env.STORAGE_HOST.getByName(`action-files-${stores++}`);
    await runInDurableObject(host, async (_instance, state) => {
      const input = bytes(2 * CHUNK + 17);
      const reused = Uint8Array.from(input);
      let transactions = 0;
      // The first chunk is stored while the rest of the one piece still waits to be copied.
      const store = new ActionFileStore({
        kv: state.storage.kv,
        transactionSync<T>(callback: () => T): T {
          if (transactions++ === 0) reused.fill(0xff);
          return state.storage.transactionSync(callback);
        },
      }, OPTIONS);
      const once = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(reused);
          controller.close();
        },
      }, { highWaterMark: 0 });

      const file = await store.captureStream(once);

      expect(bytesEqual(await store.read(file), input)).toBe(true);
    });
  });

  it("refuses a stream past maxFileBytes, keeping nothing and cancelling the source", async () => {
    await withStore(async (store, storage) => {
      const cancelled: unknown[] = [];

      await expect(store.captureStream(source(bytes(3 * CHUNK), CHUNK / 2, { cancelled })))
        .rejects.toThrow(/larger than/);

      expect(cancelled).toHaveLength(1);
      expect(fileKeys(storage)).toEqual([]);
      expect(storage.kv.get(TOTAL_KEY)).toBe(0);
    }, { maxFileBytes: 2 * CHUNK + 5 });
  });

  it("cancels the source of a refused capture even when its cleanup fails", async () => {
    const host = env.STORAGE_HOST.getByName(`action-files-${stores++}`);
    await runInDurableObject(host, async (_instance, state) => {
      let transactions = 0;
      // The first transaction stores the first chunk; the second is the refusal's cleanup.
      const store = new ActionFileStore({
        kv: state.storage.kv,
        transactionSync<T>(callback: () => T): T {
          if (++transactions === 2) throw new Error("cleanup failed");
          return state.storage.transactionSync(callback);
        },
      }, { ...OPTIONS, maxFileBytes: CHUNK + 5 });
      const cancelled: unknown[] = [];

      await expect(store.captureStream(source(bytes(2 * CHUNK), CHUNK, { cancelled })))
        .rejects.toThrow(/cleanup failed/);

      expect(cancelled).toHaveLength(1);
    });
  });

  it("refuses and frees its chunks without waiting for a source whose cancel never settles", async () => {
    await withStore(async (store, storage) => {
      const release = Promise.withResolvers<void>();
      let given = 0;
      let cancelled = false;
      const stalling = new ReadableStream<Uint8Array>({
        pull(controller) {
          given++;
          controller.enqueue(bytes(CHUNK));
        },
        cancel() {
          cancelled = true;
          return release.promise;
        },
      }, { highWaterMark: 0 });

      // A capture that waits on the cancel never settles, and the test fails on its timeout.
      await expect(store.captureStream(stalling)).rejects.toThrow(/larger than/);

      expect(cancelled).toBe(true);
      expect(given).toBe(3);
      expect(fileKeys(storage)).toEqual([]);
      expect(storage.kv.get(TOTAL_KEY)).toBe(0);
      release.resolve();
    }, { maxFileBytes: 2 * CHUNK });
  });

  it("refuses a stream past maxTotalBytes and releases only what it had counted", async () => {
    await withStore(async (store, storage) => {
      const kept = await store.capture(bytes(CHUNK));
      const keptKeys = fileKeys(storage);
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});

      const refusal = await store.captureStream(source(bytes(2 * CHUNK), CHUNK))
        .catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(ActionFileLimitError);
      // The stream is refused as all it had read; the chunk it had stored is not among the held.
      expect(refusal).toMatchObject({
        reason: "pending-actions", heldBytes: CHUNK, liveBytes: CHUNK,
        requestedBytes: 2 * CHUNK, limitBytes: 2 * CHUNK,
      });
      expect(warned).toHaveBeenCalledTimes(1);
      expect(fileKeys(storage)).toEqual(keptKeys);
      expect(storage.kv.get(TOTAL_KEY)).toBe(CHUNK);
      expect(bytesEqual(await store.read(kept), bytes(CHUNK))).toBe(true);
    }, { maxFileBytes: 2 * CHUNK, maxTotalBytes: 2 * CHUNK });
  });

  it("blames pending actions, not its own stored chunks, for a stream a live file leaves no room for", async () => {
    await withStore(async (store, storage) => {
      const live = new Set<string>();
      const tracked = new ActionFileStore(storage, {
        ...OPTIONS, maxFileBytes: 2 * CHUNK, maxTotalBytes: 2 * CHUNK, liveHandles: () => live,
      });
      live.add((await tracked.capture(bytes(CHUNK))).handle);
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errored = vi.spyOn(console, "error").mockImplementation(() => {});

      const refusal = await tracked.captureStream(source(bytes(2 * CHUNK), CHUNK))
        .catch((error: unknown) => error);

      expect(refusal).toMatchObject({
        reason: "pending-actions", heldBytes: CHUNK, liveBytes: CHUNK, requestedBytes: 2 * CHUNK,
      });
      expect((refusal as Error).message).toMatch(/Approve or reject pending actions/);
      expect(warned).toHaveBeenCalledTimes(1);
      expect(errored).not.toHaveBeenCalled();
      void store;
    });
  });

  it("says a capture still streaming holds the room, with no time by which it is released", async () => {
    await withStore(async (store, storage) => {
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errored = vi.spyOn(console, "error").mockImplementation(() => {});
      let refusal: unknown;
      // Asked for while the stream has stored its first chunk and not yet ended.
      const slow = source(bytes(2 * CHUNK), CHUNK, {
        onPull: piece => {
          if (piece !== 1) return;
          try {
            store.ensureRoom(2 * CHUNK);
          } catch (error) {
            refusal = error;
          }
        },
      });

      await store.captureStream(slow);

      expect(refusal).toBeInstanceOf(ActionFileLimitError);
      expect(refusal).toMatchObject({
        reason: "unfinished-submissions", heldBytes: CHUNK, liveBytes: 0, requestedBytes: 2 * CHUNK,
      });
      expect((refusal as Error).message).toBe(
        "Files still being captured hold 1.0 MiB of the 2.0 MiB that queued actions may hold, so " +
        "2.0 MiB more does not fit. Try again once those submissions have finished.");
      expect(warned).toHaveBeenCalledTimes(1);
      expect(errored).not.toHaveBeenCalled();
      void storage;
    }, { maxFileBytes: 2 * CHUNK, maxTotalBytes: 2 * CHUNK, liveHandles: () => [] });
  });

  it("refuses a stream past maxFileBytes without counting what it had stored of itself", async () => {
    await withStore(async store => {
      vi.spyOn(console, "warn").mockImplementation(() => {});

      const refusal = await store.captureStream(source(bytes(CHUNK + 1), CHUNK))
        .catch((error: unknown) => error);

      expect(refusal).toMatchObject({
        reason: "too-large", heldBytes: 0, liveBytes: 0, requestedBytes: CHUNK + 1, limitBytes: CHUNK,
      });
    }, { maxFileBytes: CHUNK, maxTotalBytes: 2 * CHUNK });
  });

  it("refuses a stream as all it has read, a piece larger than a chunk included", async () => {
    await withStore(async (_store, storage) => {
      const live = new Set<string>();
      const store = new ActionFileStore(storage, {
        ...OPTIONS, maxTotalBytes: 4 * CHUNK, liveHandles: () => live,
      });
      live.add((await store.capture(bytes(2 * CHUNK))).handle);
      await store.capture(bytes(CHUNK));
      vi.spyOn(console, "warn").mockImplementation(() => {});

      // One piece of three chunks: its second chunk is refused with the third still unstored.
      const refusal = await store.captureStream(source(bytes(3 * CHUNK), 3 * CHUNK))
        .catch((error: unknown) => error);

      // The live file alone leaves it no room, which waiting for the sweep would not change.
      expect(refusal).toMatchObject({
        reason: "pending-actions", liveBytes: 2 * CHUNK, requestedBytes: 3 * CHUNK,
      });
    });
  });

  it("spares, in its sweep, a capture whose bytes keep arriving, however long ago it began", async () => {
    await withStore(async (store, storage) => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
      const input = bytes(3 * CHUNK);
      // Each chunk is stored within the grace of the one before; the capture began long before it.
      const slow = source(input, CHUNK, {
        onPull: piece => {
          if (piece === 0) return;
          now.mockReturnValue(1_000 + piece * (GRACE - 1));
          store.ensureRoom(0);
        },
      });

      const file = await store.captureStream(slow);

      expect(bytesEqual(await store.read(file), input)).toBe(true);
      // Once whole and still unnamed, it is an orphan like any other.
      now.mockReturnValue(1_000 + 10 * GRACE);
      store.ensureRoom(0);
      expect(fileKeys(storage)).toEqual([]);
      expect(storage.kv.get(TOTAL_KEY)).toBe(0);
    }, { liveHandles: () => [], orphanGraceMs: GRACE });
  });

  it("takes bytes that arrive in pieces smaller than a chunk as arriving", async () => {
    await withStore(async (store, storage) => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
      const input = bytes(2 * CHUNK);
      // After its first chunk, a quarter of a chunk arrives every two thirds of the grace.
      const trickle = source(input, CHUNK / 4, {
        onPull: piece => {
          if (piece < 4) return;
          now.mockReturnValue(1_000 + (piece - 3) * Math.floor(GRACE * 2 / 3));
          store.ensureRoom(0);
        },
      });

      const file = await store.captureStream(trickle);

      expect(bytesEqual(await store.read(file), input)).toBe(true);
      void storage;
    }, { liveHandles: () => [], orphanGraceMs: GRACE });
  });

  it("does not wait for a capture whose source stopped: its chunks are swept and it fails", async () => {
    await withStore(async (store, storage) => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
      // Nothing arrives for longer than the grace after the first chunk.
      const stalled = source(bytes(2 * CHUNK), CHUNK, {
        onPull: piece => {
          if (piece !== 1) return;
          now.mockReturnValue(1_000 + GRACE + 1);
          store.ensureRoom(0);
        },
      });

      await expect(store.captureStream(stalled)).rejects.toThrow(/deleted while it was being captured/);

      expect(fileKeys(storage)).toEqual([]);
      expect(storage.kv.get(TOTAL_KEY)).toBe(0);
    }, { liveHandles: () => [], orphanGraceMs: GRACE });
  });

  it("deletes, once past the grace, what a capture cut off by its isolate left", async () => {
    const host = env.STORAGE_HOST.getByName(`action-files-${stores++}`);
    await runInDurableObject(host, async (_instance, state) => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
      const options = { ...OPTIONS, liveHandles: () => [], orphanGraceMs: GRACE };
      const stalling = Promise.withResolvers<void>();
      let given = 0;
      // Gives one chunk and never another: the capture is still waiting when its store goes away.
      const stalled = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (given++ === 0) return controller.enqueue(bytes(CHUNK));
          stalling.resolve();
          return new Promise<void>(() => {});
        },
      }, { highWaterMark: 0 });
      void new ActionFileStore(state.storage, options).captureStream(stalled).catch(() => {});
      await stalling.promise;
      expect(state.storage.kv.get(TOTAL_KEY)).toBe(CHUNK);

      // A store of the next activation knows nothing of the capture but its records.
      const next = new ActionFileStore(state.storage, options);
      next.ensureRoom(0);
      expect(state.storage.kv.get(TOTAL_KEY)).toBe(CHUNK);
      now.mockReturnValue(1_000 + GRACE);
      next.ensureRoom(0);

      expect(fileKeys(state.storage)).toEqual([]);
      expect(state.storage.kv.get(TOTAL_KEY)).toBe(0);
    });
  });

  describe("of bytes the store may already hold", () => {
    function chunkKeys(storage: DurableObjectStorage): string[] {
      return fileKeys(storage).filter(key => key.includes(":chunk:"));
    }

    it.each([
      ["whole, then streamed", false, true],
      ["streamed, then whole", true, false],
      ["streamed twice", true, true],
    ])("store them once when they are captured %s", async (_name, firstStreamed, secondStreamed) => {
      await withStore(async (store, storage) => {
        const input = bytes(2 * CHUNK + 17);
        const capture = (streamed: boolean) =>
          streamed ? store.captureStream(source(input, 700_000)) : store.capture(input);

        const first = await capture(firstStreamed);
        const second = await capture(secondStreamed);

        expect(second.handle).not.toBe(first.handle);
        expect(second.digest).toBe(first.digest);
        expect(chunkKeys(storage)).toEqual([0, 1, 2].map(index => chunkKey(first, index)));
        expect(storage.kv.get(TOTAL_KEY)).toBe(input.byteLength);

        store.delete(first);
        expect(bytesEqual(await drain(await store.readStream(second)), input)).toBe(true);
        expect(bytesEqual(await store.read(second), input)).toBe(true);
        store.delete(second);
        expectActionFilesQuiescent(storage.kv.list({ prefix: "test:" }), OPTIONS);
      });
    });

    it("hold what a whole capture stored while the stream was in flight, dropping their own chunks", async () => {
      await withStore(async (store, storage) => {
        const input = bytes(2 * CHUNK + 17);
        const firstStored = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        let offset = 0;
        // Waits, once its first chunk is stored, until the whole capture has landed.
        const paused = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (offset === CHUNK) {
              firstStored.resolve();
              await resume.promise;
            }
            if (offset >= input.byteLength) return controller.close();
            controller.enqueue(input.slice(offset, offset + CHUNK));
            offset += CHUNK;
          },
        }, { highWaterMark: 0 });

        const streaming = store.captureStream(paused);
        await firstStored.promise;
        expect(storage.kv.get(TOTAL_KEY)).toBe(CHUNK);
        const whole = await store.capture(input);
        // Until it is whole, the stream's copy counts beside the one stored meanwhile.
        expect(storage.kv.get(TOTAL_KEY)).toBe(CHUNK + input.byteLength);
        resume.resolve();
        const streamed = await streaming;

        expect(chunkKeys(storage)).toEqual([0, 1, 2].map(index => chunkKey(whole, index)));
        expect(storage.kv.get(TOTAL_KEY)).toBe(input.byteLength);
        store.delete(whole);
        expect(bytesEqual(await store.read(streamed), input)).toBe(true);
        store.delete(streamed);
        expectActionFilesQuiescent(storage.kv.list({ prefix: "test:" }), OPTIONS);
      });
    });

    it("store an empty stream once as well", async () => {
      await withStore(async (store, storage) => {
        const first = await store.captureStream(source(new Uint8Array(), 1));
        const second = await store.captureStream(source(new Uint8Array(), 1));

        store.delete(first);
        expect((await store.read(second)).byteLength).toBe(0);
        store.delete(second);
        expectActionFilesQuiescent(storage.kv.list({ prefix: "test:" }), OPTIONS);
      });
    });
  });

  it("fails with the source's own error, keeping nothing", async () => {
    await withStore(async (store, storage) => {
      let given = 0;
      const broken = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (given++ === 3) throw new Error("source broke");
          controller.enqueue(bytes(CHUNK / 2));
        },
      });

      await expect(store.captureStream(broken)).rejects.toThrow("source broke");

      expect(fileKeys(storage)).toEqual([]);
      expect(storage.kv.get(TOTAL_KEY)).toBe(0);
    });
  });

  it("fails a capture whose allocation is pruned while it is being written", async () => {
    await withStore(async (store, storage) => {
      // The first piece fills a chunk, which is stored before the second is asked for.
      const pruning = source(bytes(2 * CHUNK), CHUNK, {
        onPull: piece => {
          if (piece === 1) store.pruneUnreferenced(new Set(), Date.now() + 1);
        },
      });

      await expect(store.captureStream(pruning)).rejects.toThrow(/deleted while/);

      expect(fileKeys(storage)).toEqual([]);
      expect(storage.kv.get(TOTAL_KEY)).toBe(0);
    });
  });

  it("dates a streamed capture's allocation from when the capture began", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      await withStore(async store => {
        // The first chunk is stored at 2,000, and a sweep with cutoff 1,500 follows it: one dated
        // by its first chunk would survive it.
        const late = source(bytes(2 * CHUNK), CHUNK, {
          onPull: piece => {
            if (piece === 0) now.mockReturnValue(2_000);
            if (piece === 1) store.pruneUnreferenced(new Set(), 1_500);
          },
        });

        await expect(store.captureStream(late)).rejects.toThrow(/deleted while/);
      });
    } finally {
      now.mockRestore();
    }
  });

  it("never gives the final chunk of a file that fails its digest", async () => {
    await withStore(async (store, storage) => {
      const file = await store.capture(bytes(2 * CHUNK + 17));
      const first = storage.kv.get<Uint8Array>(chunkKey(file, 0))!;
      first[0] ^= 0xff;
      storage.kv.put(chunkKey(file, 0), first);

      const read = await readUntilError(await store.readStream(file));

      expect(String(read.error)).toMatch(/incomplete or corrupted/);
      expect(read.given).toBe(2 * CHUNK);
    });
  });

  it("streams the file it verified, though the caller's reference changes afterwards", async () => {
    await withStore(async store => {
      const input = bytes(2 * CHUNK + 17);
      // Assignable though the API type is readonly, as any caller's own object would be.
      const reference: { handle: string; size: number; digest: string } = { ...await store.capture(input) };
      const other = await store.capture(bytes(2 * CHUNK + 17).fill(0xbb));

      const stream = await store.readStream(reference);
      reference.handle = other.handle;

      expect(bytesEqual(await drain(stream), input)).toBe(true);
    });
  });

  it.each(["missing", "truncated", "wrong type"])(
    "errors at a %s chunk before giving the rest",
    async corruption => {
      await withStore(async (store, storage) => {
        const file = await store.capture(bytes(2 * CHUNK + 17));
        const key = chunkKey(file, 1);

        if (corruption === "missing") storage.kv.delete(key);
        if (corruption === "truncated") storage.kv.put(key, storage.kv.get<Uint8Array>(key)!.slice(1));
        if (corruption === "wrong type") storage.kv.put(key, "not bytes");

        const read = await readUntilError(await store.readStream(file));

        expect(String(read.error)).toMatch(/incomplete or corrupted/);
        expect(read.given).toBe(CHUNK);
      });
    },
  );

  it("refuses up front a file with an extra chunk or a reference its manifest disagrees with", async () => {
    await withStore(async (store, storage) => {
      const extra = await store.capture(bytes(17));
      storage.kv.put(chunkKey(extra, 1), new Uint8Array(1));
      const other = await store.capture(bytes(17));

      await expect(store.readStream(extra)).rejects.toThrow(/incomplete or corrupted/);
      await expect(store.readStream({ ...other, digest: "0".repeat(64) }))
        .rejects.toThrow(/incomplete or corrupted/);
      await expect(store.readStream({ size: 1, digest: "0".repeat(64) } as ActionFileReference))
        .rejects.toThrow(/reject and resubmit/i);
    });
  });
});
