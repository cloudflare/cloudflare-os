import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTION_FILE_CHUNK_BYTES,
  ActionFileLimitError,
  ActionFileStore,
  type ActionFileReference,
  type ActionFileStoreOptions,
} from "../src/action-files";
import { expectActionFilesQuiescent } from "./action-files-quiescence";
import { fakeKv, type FakeKv } from "./fake-kv";

// This suite runs in Node, while the package intentionally excludes Node globals from its types.
const nodeBuffer = (globalThis as typeof globalThis & {
  Buffer: { from(value: Uint8Array): Uint8Array };
}).Buffer;

const OPTIONS: ActionFileStoreOptions = {
  filePrefix: "test:file:",
  allocationPrefix: "test:allocation:",
  maxFileBytes: 3 * ACTION_FILE_CHUNK_BYTES,
  maxTotalBytes: 6 * ACTION_FILE_CHUNK_BYTES,
};

function actionFiles(overrides: Partial<ActionFileStoreOptions> = {}): {
  store: ActionFileStore;
  kv: FakeKv;
} {
  const kv = fakeKv();
  const storage = { kv, transactionSync<T>(callback: () => T): T { return callback(); } };
  return { store: new ActionFileStore(storage, { ...OPTIONS, ...overrides }), kv };
}

const HOUR = 60 * 60 * 1000;

/** The refusal `call` throws, with what the store logged for it. */
async function refused(call: () => unknown): Promise<{
  error: ActionFileLimitError; warned: unknown[][]; errored: unknown[][];
}> {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const thrown = await Promise.resolve().then(call).then(
      () => { throw new Error("the call was not refused"); }, (reason: unknown) => reason);
    expect(thrown).toBeInstanceOf(ActionFileLimitError);
    return {
      error: thrown as ActionFileLimitError,
      warned: [...warn.mock.calls], errored: [...error.mock.calls],
    };
  } finally {
    warn.mockRestore();
    error.mockRestore();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** Seeds a three-byte file as the version-1 layout stored it, counted in the aggregate. */
function seedVersion1(kv: FakeKv): ActionFileReference {
  const file = {
    handle: "00000000-0000-4000-8000-000000000001",
    size: 3,
    digest: "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
  };
  kv.put(`test:file:${file.handle}:manifest`, { ...file, version: 1, chunks: 1 });
  kv.put(`test:file:${file.handle}:chunk:0000`, Uint8Array.from([1, 2, 3]));
  kv.put(`test:allocation:${file.handle}`, { version: 1, size: 3, chunks: 1, createdAt: 1 });
  kv.put("test:allocation:totalBytes", 3);
  return file;
}

function chunkKeys(kv: FakeKv, file: ActionFileReference): string[] {
  return kv.keys().filter(key => key.includes(`${file.handle}:chunk:`));
}

/** `length` bytes, which differ from those of another `salt`. */
function bytes(length: number, salt = 0): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => (index + salt) % 251);
}

// `toEqual` walks a typed array element by element, which is too slow for multi-MiB inputs.
function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

describe("ActionFileStore", () => {
  it.each([
    ["empty", 0],
    ["one chunk", 17],
    ["multiple chunks", ACTION_FILE_CHUNK_BYTES + 17],
  ])("round trips an %s file", async (_name, length) => {
    const { store } = actionFiles();
    const input = bytes(length);

    const file = await store.capture(input);

    expect(file.size).toBe(length);
    expect(file.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(bytesEqual(await store.read(file), input)).toBe(true);
  });

  it.each([
    ["Uint8Array", bytes(32)],
    ["Buffer", nodeBuffer.from(bytes(32))],
  ])("snapshots %s chunks before yielding to caller mutation", async (_type, input) => {
    const { store } = actionFiles();
    const expected = Uint8Array.from(input);

    const capture = store.capture(input);
    input.fill(255);

    expect(await store.read(await capture)).toEqual(expected);
  });

  it.each(["missing", "extra", "truncated", "wrong type", "corrupted"])(
    "rejects %s chunks before returning bytes",
    async corruption => {
      const { store, kv } = actionFiles();
      const file = await store.capture(bytes(ACTION_FILE_CHUNK_BYTES + 17));
      const keys = chunkKeys(kv, file);

      if (corruption === "missing") kv.delete(keys[1]);
      if (corruption === "extra") kv.put(`test:file:${file.handle}:chunk:0002`, new Uint8Array());
      if (corruption === "truncated") kv.put(keys[0], kv.get<Uint8Array>(keys[0])!.slice(1));
      if (corruption === "wrong type") kv.put(keys[0], "not bytes");
      if (corruption === "corrupted") {
        const chunk = kv.get<Uint8Array>(keys[0])!;
        chunk[0] ^= 0xff;
        kv.put(keys[0], chunk);
      }

      await expect(store.read(file)).rejects.toThrow(/incomplete or corrupted/);
      store.delete(file);
      expect(chunkKeys(kv, file)).toEqual([]);
    },
  );

  it("rejects a reference that disagrees with its manifest", async () => {
    const { store } = actionFiles();
    const file = await store.capture(bytes(3));

    await expect(store.read({ ...file, digest: "0".repeat(64) }))
      .rejects.toThrow(/incomplete or corrupted/);
  });

  it("fails obsolete references closed with resubmission guidance", async () => {
    const { store } = actionFiles();

    await expect(store.read({ size: 1, digest: "0".repeat(64) } as ActionFileReference))
      .rejects.toThrow(/reject and resubmit/i);
  });

  it("enforces per-file and aggregate byte limits without partial writes", async () => {
    const { store, kv } = actionFiles({ maxFileBytes: 4, maxTotalBytes: 5 });

    await expect(store.capture(bytes(5))).rejects.toThrow(/larger than 4 bytes/);
    expect(kv.keys()).toEqual([]);

    await store.capture(bytes(3));
    await store.capture(bytes(2));
    const keysAtLimit = kv.keys();
    await expect(store.capture(bytes(1))).rejects.toThrow(/hold 5 bytes of the 5 bytes/);
    expect(kv.keys()).toEqual(keysAtLimit);
  });

  it.each(["invalid", -1, 6 * ACTION_FILE_CHUNK_BYTES, undefined])(
    "recounts an aggregate counter that reads %j from the files it holds", async total => {
      const { store, kv } = actionFiles();
      const kept = await store.capture(bytes(1));
      const deleted = await store.capture(bytes(2));
      if (total === undefined) kv.delete("test:allocation:totalBytes");
      else kv.put("test:allocation:totalBytes", total);

      store.delete(deleted);
      await store.capture(bytes(4));

      expect(kv.get("test:allocation:totalBytes")).toBe(5);
      expect(await store.read(kept)).toEqual(bytes(1));
    });

  it("says what pending actions hold when their files leave no room, and warns once", async () => {
    const { store, kv } = actionFiles({ maxFileBytes: 4, maxTotalBytes: 5, vendorId: "test-vendor" });
    await store.capture(bytes(3));
    const keys = kv.keys();

    const { error, warned, errored } = await refused(() => store.capture(bytes(3, 1)));

    expect(error).toMatchObject({
      name: "ActionFileLimitError", reason: "pending-actions",
      heldBytes: 3, liveBytes: 3, requestedBytes: 3, limitBytes: 5,
    });
    expect(error.message).toBe(
      "Files of pending actions hold 3 bytes of the 5 bytes that queued actions may hold, so " +
      "3 bytes more does not fit. Approve or reject pending actions that carry files, then try again.");
    expect(errored).toEqual([]);
    expect(warned).toHaveLength(1);
    expect(warned[0]![0]).toMatchObject({
      component: "gatekeeper.action-files", vendorId: "test-vendor", event: "action-files.refused",
      reason: "pending-actions", heldBytes: 3, liveBytes: 3, requestedBytes: 3, limitBytes: 5,
    });
    expect(kv.keys()).toEqual(keys);
  });

  it("says a file over the per-file limit can never fit, and warns once", async () => {
    const { store } = actionFiles({ maxFileBytes: 4, maxTotalBytes: 5 });
    await store.capture(bytes(1));

    const { error, warned, errored } = await refused(() => store.capture(bytes(5)));

    expect(error).toMatchObject({
      reason: "too-large", heldBytes: 1, liveBytes: 1, requestedBytes: 5, limitBytes: 4,
    });
    expect(error.message).toBe("Cannot retain a queued-action file larger than 4 bytes.");
    expect(errored).toEqual([]);
    expect(warned).toHaveLength(1);
  });

  describe("given the handles that are live", () => {
    function tracked(overrides: Partial<ActionFileStoreOptions> = {}) {
      const live = new Set<string>();
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      const files = actionFiles({ liveHandles: () => live, ...overrides });
      return { ...files, live, now };
    }

    it("deletes, before a capture, the files no live record names once they are past the grace", async () => {
      const { store, kv, live, now } = tracked();
      const pending = await store.capture(bytes(1));
      live.add(pending.handle);
      const abandoned = await store.capture(bytes(2));
      now.mockReturnValue(1_000_000 + HOUR - 1);
      const inFlight = await store.capture(bytes(3));
      now.mockReturnValue(1_000_000 + HOUR);

      await store.capture(bytes(4));

      expect(await store.read(pending)).toEqual(bytes(1));
      expect(await store.read(inFlight)).toEqual(bytes(3));
      expect(kv.keys().some(key => key.includes(abandoned.handle))).toBe(false);
      expect(kv.get("test:allocation:totalBytes")).toBe(8);
    });

    it("keeps an unnamed file for exactly the grace it is given", async () => {
      const { store, kv, now } = tracked({ orphanGraceMs: 10 });
      const abandoned = await store.capture(bytes(2));

      now.mockReturnValue(1_000_009);
      store.ensureRoom(0);
      expect(await store.read(abandoned)).toEqual(bytes(2));

      now.mockReturnValue(1_000_010);
      store.ensureRoom(0);
      expectActionFilesQuiescent(kv.list({ prefix: "" }), OPTIONS);
    });

    it("deletes nothing unasked without them", async () => {
      const { store, now } = tracked({ liveHandles: undefined });
      const kept = await store.capture(bytes(2));
      now.mockReturnValue(1_000_000 + 100 * HOUR);

      await store.capture(bytes(3));

      expect(await store.read(kept)).toEqual(bytes(2));
    });

    it("makes room by the sweep instead of refusing", async () => {
      const { store, now } = tracked({ maxFileBytes: 4, maxTotalBytes: 5 });
      await store.capture(bytes(4));
      now.mockReturnValue(1_000_000 + HOUR);

      await expect(store.capture(bytes(4))).resolves.toMatchObject({ size: 4 });
    });

    it("says when the room unfinished submissions hold is released, as an error logged once", async () => {
      const { store, live, now } = tracked({ maxFileBytes: 4, maxTotalBytes: 6, vendorId: "test-vendor" });
      const pending = await store.capture(bytes(1));
      live.add(pending.handle);
      await store.capture(bytes(2));
      now.mockReturnValue(1_000_000 + 60_000);
      await store.capture(bytes(3));
      now.mockReturnValue(1_000_000 + 90_000);

      const { error, warned, errored } = await refused(() => store.capture(bytes(2, 1)));

      expect(error).toMatchObject({
        reason: "unfinished-submissions",
        heldBytes: 6, liveBytes: 1, requestedBytes: 2, limitBytes: 6,
      });
      expect(error.message).toBe(
        "Files that no pending action names hold 5 bytes of the 6 bytes that queued actions " +
        "may hold, so 2 bytes more does not fit. Unless an action comes to name them, that space " +
        "is released by " +
        `${new Date(1_000_000 + 60_000 + HOUR).toISOString()}; try again then.`);
      expect(warned).toEqual([]);
      expect(errored).toHaveLength(1);
      expect(errored[0]![0]).toMatchObject({
        component: "gatekeeper.action-files", vendorId: "test-vendor", event: "action-files.refused",
        reason: "unfinished-submissions",
      });
    });

    it("blames pending actions when their files alone leave no room", async () => {
      const { store, live } = tracked({ maxFileBytes: 4, maxTotalBytes: 6 });
      for (const size of [3, 2]) live.add((await store.capture(bytes(size))).handle);
      await store.capture(bytes(1));

      const { error } = await refused(() => store.capture(bytes(2, 1)));

      expect(error).toMatchObject({ reason: "pending-actions", heldBytes: 6, liveBytes: 5 });
    });

    it("keeps bytes a live handle shares with one it deletes, and counts them as live", async () => {
      const { store, kv, live, now } = tracked({ maxFileBytes: 4, maxTotalBytes: 5 });
      const abandoned = await store.capture(bytes(4));
      const pending = await store.capture(bytes(4));
      live.add(pending.handle);
      now.mockReturnValue(1_000_000 + HOUR);

      const { error } = await refused(() => store.capture(bytes(2, 1)));

      expect(error).toMatchObject({ reason: "pending-actions", heldBytes: 4, liveBytes: 4 });
      expect(kv.get(`test:allocation:${abandoned.handle}`)).toBeUndefined();
      expect(await store.read(pending)).toEqual(bytes(4));
    });

    it("deletes a version-1 file no live record names, manifest and all", async () => {
      const { store, kv, now } = tracked();
      const file = seedVersion1(kv);
      now.mockReturnValue(1_000_000 + HOUR);

      store.ensureRoom(0);

      expectActionFilesQuiescent(kv.list({ prefix: "" }), OPTIONS);
      await expect(store.read(file)).rejects.toThrow(/incomplete or corrupted/);
    });
  });

  describe("ensureRoom", () => {
    it("refuses what a capture would, capturing nothing, and passes what fits", async () => {
      const { store, kv } = actionFiles({ maxFileBytes: 4, maxTotalBytes: 6 });
      await store.capture(bytes(3));
      const keys = kv.keys();

      expect(() => store.ensureRoom(3)).not.toThrow();
      const { error, warned } = await refused(() => store.ensureRoom(4));

      expect(error).toMatchObject({
        reason: "pending-actions", heldBytes: 3, liveBytes: 3, requestedBytes: 4, limitBytes: 6,
      });
      expect(warned).toHaveLength(1);
      expect(kv.keys()).toEqual(keys);
    });

    it("says an action whose files pass the whole limit can never fit", async () => {
      const { store } = actionFiles({ maxFileBytes: 2 * 1024, maxTotalBytes: 3 * 1024 });

      const { error } = await refused(() => store.ensureRoom(4 * 1024 + 512));

      expect(error).toMatchObject({ reason: "too-large", requestedBytes: 4608, limitBytes: 3072 });
      expect(error.message).toBe(
        "This action's files total 4.5 KiB, more than the 3.0 KiB that queued actions may hold " +
        "at once. Send fewer or smaller files in one action.");
    });

    it("counts room the sweep frees", async () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      const { store } = actionFiles({ maxFileBytes: 4, maxTotalBytes: 5, liveHandles: () => [] });
      await store.capture(bytes(4));

      expect(() => store.ensureRoom(2)).toThrow(/no pending action names/);
      now.mockReturnValue(1_000_000 + HOUR);
      expect(() => store.ensureRoom(5)).not.toThrow();
    });

    it.each([-1, 1.5, Number.NaN])("rejects %j bytes", bad => {
      const { store } = actionFiles();

      expect(() => store.ensureRoom(bad)).toThrow(RangeError);
    });
  });

  it("deletes every chunk idempotently and releases its allocation", async () => {
    const { store, kv } = actionFiles();
    const file = await store.capture(bytes(ACTION_FILE_CHUNK_BYTES + 1));

    store.delete(file);
    store.delete(file);

    expect(kv.keys().some(key => key.includes(file.handle))).toBe(false);
    expect(kv.get("test:allocation:totalBytes")).toBe(0);
    await expect(store.read(file)).rejects.toThrow(/incomplete or corrupted/);
  });

  it("releases accounting when the manifest is missing", async () => {
    const { store, kv } = actionFiles();
    const file = await store.capture(bytes(3));
    kv.delete(`test:file:${file.handle}:manifest`);

    store.delete(file);

    expect(kv.keys().some(key => key.includes(file.handle))).toBe(false);
    expect(kv.get("test:allocation:totalBytes")).toBe(0);
  });

  it("deletes a file's chunks by key, never reading them back", async () => {
    const kv = fakeKv();
    const listed: string[] = [];
    const storage = {
      kv: {
        ...kv,
        list: <T>(options: Parameters<FakeKv["list"]>[0]) => {
          const found = [...kv.list<T>(options)];
          listed.push(...found.map(([key]) => key));
          return found;
        },
      },
      transactionSync<T>(callback: () => T): T { return callback(); },
    };
    const store = new ActionFileStore(storage, OPTIONS);
    const file = await store.capture(bytes(2 * ACTION_FILE_CHUNK_BYTES + 1));

    store.delete(file);

    expect(listed.filter(key => key.includes(":chunk:"))).toEqual([]);
    expect(kv.keys()).toEqual(["test:allocation:totalBytes"]);
  });

  it("deletes a file whose damaged content record claims more chunks than the key format holds", () => {
    const kv = fakeKv();
    let deletes = 0;
    const storage = {
      kv: {
        ...kv,
        delete: (key: string) => {
          // Fails fast rather than looping toward the billions of chunks the allocation claims.
          if (++deletes > 10_010) throw new Error("deleted chunk keys past the key format");
          kv.delete(key);
        },
      },
      transactionSync<T>(callback: () => T): T { return callback(); },
    };
    const store = new ActionFileStore(storage, OPTIONS);
    const handle = "00000000-0000-4000-8000-000000000002";
    kv.put(`test:file:${handle}:chunk:0000`, Uint8Array.from([1]));
    kv.put(`test:allocation:${handle}`, { version: 2, content: handle, createdAt: 1 });
    kv.put(`test:allocation:content:${handle}`, {
      version: 2,
      size: Number.MAX_SAFE_INTEGER,
      chunks: Math.ceil(Number.MAX_SAFE_INTEGER / ACTION_FILE_CHUNK_BYTES),
      holders: 1,
    });
    kv.put("test:allocation:totalBytes", 1);

    store.delete({ handle, size: 1, digest: "0".repeat(64) });

    expect(kv.keys()).toEqual(["test:allocation:totalBytes"]);
  });

  it("prunes stale unreferenced files while retaining referenced and young files", async () => {
    const { store, kv } = actionFiles();
    const retained = await store.capture(bytes(1));
    const orphaned = await store.capture(bytes(2));
    const young = await store.capture(bytes(3));

    const youngAllocation = kv.get<{ createdAt: number }>(`test:allocation:${young.handle}`)!;
    youngAllocation.createdAt = Date.now() + 60_000;
    kv.put(`test:allocation:${young.handle}`, youngAllocation);
    store.pruneUnreferenced(new Set([retained.handle]), Date.now() + 1);

    await expect(store.read(retained)).resolves.toEqual(bytes(1));
    await expect(store.read(young)).resolves.toEqual(bytes(3));
    expect(kv.keys().some(key => key.includes(orphaned.handle))).toBe(false);
    expect(kv.get("test:allocation:totalBytes")).toBe(4);
  });

  it("keeps every record under the two prefixes it is given", async () => {
    const { store, kv } = actionFiles({
      filePrefix: "gmail:forwardSnapshot:",
      allocationPrefix: "gmail:forwardSnapshotAllocation:",
    });
    const file = await store.capture(bytes(ACTION_FILE_CHUNK_BYTES + 1));

    expect(kv.keys()).toEqual([
      `gmail:forwardSnapshot:${file.handle}:chunk:0000`,
      `gmail:forwardSnapshot:${file.handle}:chunk:0001`,
      `gmail:forwardSnapshot:${file.handle}:manifest`,
      `gmail:forwardSnapshotAllocation:${file.handle}`,
      `gmail:forwardSnapshotAllocation:content:${file.handle}`,
      `gmail:forwardSnapshotAllocation:digest:${file.digest}`,
      "gmail:forwardSnapshotAllocation:totalBytes",
    ].toSorted());
  });

  describe("identical bytes", () => {
    it("are stored and counted once, however many captures hold them", async () => {
      const { store, kv } = actionFiles({ maxTotalBytes: 3 * ACTION_FILE_CHUNK_BYTES });
      const input = bytes(2 * ACTION_FILE_CHUNK_BYTES + 5);

      const files = [await store.capture(input), await store.capture(input), await store.capture(input)];

      expect(new Set(files.map(file => file.handle)).size).toBe(3);
      expect(kv.keys().filter(key => key.includes(":chunk:"))).toEqual(chunkKeys(kv, files[0]!));
      expect(chunkKeys(kv, files[0]!)).toHaveLength(3);
      expect(kv.get("test:allocation:totalBytes")).toBe(input.byteLength);
      for (const file of files) expect(bytesEqual(await store.read(file), input)).toBe(true);
    });

    it("are not taken for bytes that only share their size", async () => {
      const { store, kv } = actionFiles();

      const one = await store.capture(bytes(7));
      const other = await store.capture(bytes(7, 1));

      expect(kv.get("test:allocation:totalBytes")).toBe(14);
      expect(await store.read(one)).toEqual(bytes(7));
      expect(await store.read(other)).toEqual(bytes(7, 1));
    });

    it.each([
      ["the capture that stored them first", [0, 1, 2]],
      ["the capture that stored them last", [2, 1, 0]],
      ["the capture that stored them twice over", [0, 0, 2, 1]],
    ])("stay until their last holder is deleted, deleting %s", async (_name, order) => {
      const { store, kv } = actionFiles();
      const input = bytes(ACTION_FILE_CHUNK_BYTES + 5);
      const files = [await store.capture(input), await store.capture(input), await store.capture(input)];
      const deleted = new Set<number>();

      for (const at of order) {
        store.delete(files[at]);
        deleted.add(at);
        for (const [index, file] of files.entries()) {
          if (deleted.has(index)) {
            await expect(store.read(file)).rejects.toThrow(/incomplete or corrupted/);
          } else {
            expect(bytesEqual(await store.read(file), input)).toBe(true);
          }
        }
        expect(kv.get("test:allocation:totalBytes")).toBe(deleted.size < 3 ? input.byteLength : 0);
      }

      expectActionFilesQuiescent(kv.list({ prefix: "" }), OPTIONS);
    });

    it("are stored again once nothing holds them", async () => {
      const { store, kv } = actionFiles();
      store.delete(await store.capture(bytes(9)));

      const again = await store.capture(bytes(9));

      expect(chunkKeys(kv, again)).toHaveLength(1);
      expect(await store.read(again)).toEqual(bytes(9));
      store.delete(again);
      expectActionFilesQuiescent(kv.list({ prefix: "" }), OPTIONS);
    });

    it("need no room when they are already stored", async () => {
      const { store } = actionFiles({ maxFileBytes: 4, maxTotalBytes: 4 });
      await store.capture(bytes(4));

      await expect(store.capture(bytes(4))).resolves.toMatchObject({ size: 4 });
      await expect(store.capture(bytes(1, 1))).rejects.toThrow(/hold 4 bytes of the 4 bytes/);
    });
  });

  describe("ensureRoomFor", () => {
    it("needs no room for bytes the store holds, and room once for bytes that recur", async () => {
      const { store, kv } = actionFiles({ maxFileBytes: 4, maxTotalBytes: 6 });
      await store.capture(bytes(4));

      // A raw total of 12 bytes, of which only two are new.
      await store.ensureRoomFor([bytes(4), bytes(2, 1), bytes(2, 1), bytes(4)]);
      expect(() => store.ensureRoom(12)).toThrow(ActionFileLimitError);

      await expect(store.ensureRoomFor([bytes(2, 1), bytes(1, 2)])).rejects.toMatchObject({
        reason: "pending-actions", heldBytes: 4, requestedBytes: 3, limitBytes: 6,
      });
      await expect(store.ensureRoomFor([bytes(5)])).rejects.toMatchObject({
        reason: "too-large", requestedBytes: 5, limitBytes: 4,
      });
      // Too large together even though one of them is held: resolving actions would not help.
      await expect(store.ensureRoomFor([bytes(4), bytes(3, 1)])).rejects.toMatchObject({
        reason: "too-large", requestedBytes: 7, limitBytes: 6,
      });
      // Nothing was captured or reserved by asking.
      expect(kv.get("test:allocation:totalBytes")).toBe(4);
    });
  });

  describe("a version-1 file", () => {
    it("is read as it was, by the reference its records were written with", async () => {
      const { store, kv } = actionFiles();
      const file = seedVersion1(kv);

      expect(await store.read(file)).toEqual(Uint8Array.from([1, 2, 3]));

      // Its records now name a content under its own handle, over the chunk where it was.
      expect(kv.get(`test:file:${file.handle}:manifest`)).toEqual(
        { ...file, version: 2, chunks: 1, content: file.handle });
      expect(kv.get(`test:allocation:${file.handle}`)).toEqual(
        { version: 2, content: file.handle, createdAt: 1 });
      expect(chunkKeys(kv, file)).toEqual([`test:file:${file.handle}:chunk:0000`]);
    });

    it("stays counted, survives a sweep while a live record names it, and is what the same bytes hold", async () => {
      const live = new Set<string>();
      const { store, kv } = actionFiles({ liveHandles: () => live });
      const file = seedVersion1(kv);
      live.add(file.handle);
      // Wrong before the first sweep, which recounts it from the file itself.
      kv.put("test:allocation:totalBytes", 0);

      const current = await store.capture(Uint8Array.from([1, 2, 3]));

      expect(kv.get("test:allocation:totalBytes")).toBe(3);
      expect(await store.read(file)).toEqual(Uint8Array.from([1, 2, 3]));
      expect(chunkKeys(kv, current)).toEqual([]);
      store.delete(file);
      // The bytes go with the last handle that holds them.
      expect(await store.read(current)).toEqual(Uint8Array.from([1, 2, 3]));
      store.delete(current);
      expectActionFilesQuiescent(kv.list({ prefix: "" }), OPTIONS);
    });

    it("holds the content an earlier file of the same bytes became, which outlives that file", async () => {
      const { store, kv } = actionFiles({ maxFileBytes: 3, maxTotalBytes: 4 });
      const first = seedVersion1(kv);
      const second = { ...first, handle: "00000000-0000-4000-8000-000000000002" };
      kv.put(`test:file:${second.handle}:manifest`, { ...second, version: 1, chunks: 1 });
      kv.put(`test:file:${second.handle}:chunk:0000`, Uint8Array.from([1, 2, 3]));
      kv.put(`test:allocation:${second.handle}`, { version: 1, size: 3, chunks: 1, createdAt: 1 });

      kv.put("test:allocation:totalBytes", 6);

      // Read before any sweep recounts: the second file's own copy stops counting as it goes.
      expect(await store.read(first)).toEqual(Uint8Array.from([1, 2, 3]));
      expect(await store.read(second)).toEqual(Uint8Array.from([1, 2, 3]));

      // Stored once, so both fit a store neither could share with a copy of itself.
      expect(kv.get("test:allocation:totalBytes")).toBe(3);
      expect(chunkKeys(kv, second)).toEqual([]);
      store.delete(first);
      expect(await store.read(second)).toEqual(Uint8Array.from([1, 2, 3]));
      // The same bytes are still found, and need no room of their own.
      await store.capture(Uint8Array.from([9]));
      const again = await store.capture(Uint8Array.from([1, 2, 3]));
      expect(kv.get("test:allocation:totalBytes")).toBe(4);
      for (const file of [second, again]) store.delete(file);
      expect(kv.get("test:allocation:totalBytes")).toBe(1);
    });

    it("is deleted by the sweep once nothing live names it, as any file is", async () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1 + HOUR);
      const { store, kv } = actionFiles({ liveHandles: () => [] });
      seedVersion1(kv);

      store.ensureRoom(0);

      expectActionFilesQuiescent(kv.list({ prefix: "" }), OPTIONS);
      now.mockRestore();
    });

    it("that a capture cut short left is counted, never read, and deleted whole", async () => {
      const { store, kv } = actionFiles();
      const file = seedVersion1(kv);
      kv.delete(`test:file:${file.handle}:manifest`);

      store.ensureRoom(0);

      expect(kv.get("test:allocation:totalBytes")).toBe(3);
      await expect(store.read(file)).rejects.toThrow(/incomplete or corrupted/);
      store.delete(file);
      expectActionFilesQuiescent(kv.list({ prefix: "" }), OPTIONS);
    });

    it("is deleted whole by a delete or a prune that comes before any sweep", () => {
      for (const remove of [
        (store: ActionFileStore, file: ActionFileReference) => store.delete(file),
        (store: ActionFileStore) => store.pruneUnreferenced(new Set(), 1),
      ]) {
        const { store, kv } = actionFiles();
        const file = seedVersion1(kv);

        remove(store, file);

        expect(kv.keys()).toEqual(["test:allocation:totalBytes"]);
      }
    });
  });

  it.each([
    [{ maxFileBytes: 0 }, /maxFileBytes must be a positive safe integer/],
    [{ maxTotalBytes: 0 }, /maxTotalBytes must be a positive safe integer/],
    // Chunk keys carry four-digit indices, which stop sorting in index order past 10,000 chunks.
    [{ maxFileBytes: 10_000 * ACTION_FILE_CHUNK_BYTES + 1 }, /maxFileBytes must be at most/],
    [{ maxFileBytes: 5, maxTotalBytes: 4 }, /maxFileBytes must be at most maxTotalBytes, got 5 and 4/],
    [{ orphanGraceMs: 0 }, /orphanGraceMs must be a positive safe integer/],
  ] as const)("rejects invalid limits %#", (overrides, error) => {
    expect(() => actionFiles(overrides)).toThrow(error);
  });
});
