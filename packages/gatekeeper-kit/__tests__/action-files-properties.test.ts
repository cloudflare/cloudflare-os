// Property: an action-file store under a gatekeeper's captures and the records that come to name
// them. fast-check generates a sequence in which files are captured, some with bytes the store
// already holds, a record names a capture or never does, records resolve with or without their
// file being deleted, and time passes. Each sequence is replayed against an `ActionFileStore`
// given the live handles. After every step the call's outcome, the aggregate counter, the stored
// chunks and what every handle ever issued reads back are checked against a model, and a store
// the model says holds nothing must hold no record at all.
//
// The model follows USAGE.md's "Actions and files". A capture or an `ensureRoom()` call first
// sweeps the files no record names once they are past the grace. Bytes count once however many
// handles hold them, and stay until the last of those is deleted. A file over the per-file limit
// is refused before the sweep; otherwise new bytes are refused when they do not fit, for the
// pending actions when live files alone leave no room and for unfinished submissions when the
// sweep would in time make it.

import * as fc from "fast-check";
import { expect, it, vi } from "vitest";
import { PROPERTY_RUN_OPTIONS } from "@gadgets/scripts/property-runs";
import {
  ActionFileLimitError, ActionFileStore, type ActionFileLimitReason, type ActionFileReference,
  type ActionFileStorage,
} from "../src/action-files";
import { expectActionFilesQuiescent } from "./action-files-quiescence";
import { fakeKv, type FakeKv } from "./fake-kv";

const OPTIONS = {
  filePrefix: "test:file:", allocationPrefix: "test:allocation:", maxFileBytes: 4, maxTotalBytes: 8,
};
const GRACE = 100;
const TOTAL_KEY = "test:allocation:totalBytes";

/** The bytes a capture may carry: two of a size, an empty one, and one over the per-file limit. */
const CONTENTS = [[], [1], [2, 2], [3, 3, 3], [4, 4, 4], [5, 5, 5, 5], [6, 6, 6, 6, 6]]
  .map(bytes => Uint8Array.from(bytes));

// `pick` chooses, modulo the count, among every handle issued so far, deleted ones included.
type Step =
  | { do: "capture"; content: number; named: boolean }
  | { do: "ensureRoom"; bytes: number }
  | { do: "resolve"; pick: number; deletes: boolean }
  | { do: "prune" }
  | { do: "wait"; ms: number };

type Modeled = { content: number; createdAt: number; live: boolean; deleted: boolean };

class StoreModel {
  files: Modeled[] = [];
  now = 1_000;

  /** The contents held, each once. */
  #held(live = false): Set<number> {
    return new Set(this.files.filter(file => !file.deleted && (!live || file.live))
      .map(file => file.content));
  }

  #bytes(contents: Set<number>): number {
    return [...contents].reduce((total, content) => total + CONTENTS[content]!.byteLength, 0);
  }

  heldBytes(): number {
    return this.#bytes(this.#held());
  }

  /** How many chunks are stored: one for each held content that has any bytes. */
  chunks(): number {
    return [...this.#held()].filter(content => CONTENTS[content]!.byteLength > 0).length;
  }

  sweep(): void {
    for (const file of this.files) {
      if (!file.live && file.createdAt <= this.now - GRACE) file.deleted = true;
    }
  }

  /** Why `bytes` more are refused, if they are. */
  #refusal(bytes: number): ActionFileLimitReason | undefined {
    if (bytes > OPTIONS.maxTotalBytes) return "too-large";
    if (this.heldBytes() + bytes <= OPTIONS.maxTotalBytes) return undefined;
    return this.#bytes(this.#held(true)) + bytes > OPTIONS.maxTotalBytes
      ? "pending-actions"
      : "unfinished-submissions";
  }

  capture(content: number, named: boolean): ActionFileLimitReason | undefined {
    const size = CONTENTS[content]!.byteLength;
    if (size > OPTIONS.maxFileBytes) return "too-large";
    this.sweep();
    const refusal = this.#held().has(content) ? undefined : this.#refusal(size);
    if (refusal === undefined) {
      this.files.push({ content, createdAt: this.now, live: named, deleted: false });
    }
    return refusal;
  }

  ensureRoom(bytes: number): ActionFileLimitReason | undefined {
    this.sweep();
    return this.#refusal(bytes);
  }
}

/** Storage whose transactions roll back when they throw, as a Durable Object's do. */
function storage(kv: FakeKv): ActionFileStorage {
  return {
    kv,
    transactionSync<T>(callback: () => T): T {
      const before = [...kv.list<unknown>({ prefix: "" })];
      try {
        return callback();
      } catch (error) {
        for (const key of kv.keys()) kv.delete(key);
        for (const [key, value] of before) kv.put(key, value);
        throw error;
      }
    },
  };
}

const reasonOf = (call: () => unknown): Promise<ActionFileLimitReason | undefined> =>
  Promise.resolve().then(call).then(() => undefined, (error: unknown) => {
    if (!(error instanceof ActionFileLimitError)) throw error;
    return error.reason;
  });

async function replay(steps: Step[]) {
  const model = new StoreModel();
  const now = vi.spyOn(Date, "now").mockImplementation(() => model.now);
  try {
    const kv = fakeKv();
    const live = new Set<string>();
    const store = new ActionFileStore(storage(kv), {
      ...OPTIONS, orphanGraceMs: GRACE, liveHandles: () => live,
    });
    /** Every handle issued, in the model's order. */
    const issued: ActionFileReference[] = [];

    for (const [index, step] of steps.entries()) {
      const label = `step ${index} (${JSON.stringify(step)})`;
      if (step.do === "capture") {
        let file: ActionFileReference | undefined;
        const refused = await reasonOf(async () => {
          file = await store.capture(CONTENTS[step.content]!);
        });
        expect(refused, `${label}: refusal`).toBe(model.capture(step.content, step.named));
        if (file !== undefined) {
          issued.push(file);
          if (step.named) live.add(file.handle);
        }
      } else if (step.do === "ensureRoom") {
        expect(await reasonOf(() => store.ensureRoom(step.bytes)), `${label}: refusal`)
          .toBe(model.ensureRoom(step.bytes));
      } else if (step.do === "resolve") {
        if (issued.length === 0) continue;
        const at = step.pick % issued.length;
        live.delete(issued[at]!.handle);
        model.files[at]!.live = false;
        if (step.deletes) {
          store.delete(issued[at]);
          model.files[at]!.deleted = true;
        }
      } else if (step.do === "prune") {
        store.pruneUnreferenced(live, model.now - GRACE);
        model.sweep();
      } else {
        model.now += step.ms;
      }

      expect(kv.get<number>(TOTAL_KEY) ?? 0, `${label}: bytes counted`).toBe(model.heldBytes());
      expect(kv.keys().filter(key => key.includes(":chunk:")), `${label}: chunks stored`)
        .toHaveLength(model.chunks());
      for (const [at, file] of issued.entries()) {
        const { content, deleted } = model.files[at]!;
        const read = await store.read(file).catch(() => undefined);
        expect(read, `${label}: file ${at}`).toEqual(deleted ? undefined : CONTENTS[content]);
      }
      if (model.files.every(file => file.deleted)) {
        expectActionFilesQuiescent(kv.list({ prefix: "" }), OPTIONS);
      }
    }
  } finally {
    now.mockRestore();
  }
}

const content = fc.nat({ max: CONTENTS.length - 1 });
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ do: fc.constant("capture" as const), content, named: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("ensureRoom" as const), bytes: fc.nat({ max: 10 }) }) },
  {
    weight: 4,
    arbitrary: fc.record({
      do: fc.constant("resolve" as const), pick: fc.nat({ max: 11 }),
      // A record that goes away without its file being deleted leaves the file to the sweep.
      deletes: fc.constantFrom(true, true, false),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ do: "prune" as const }) },
  { weight: 3, arbitrary: fc.record({ do: fc.constant("wait" as const), ms: fc.constantFrom(1, 50, 99, 100) }) },
);

const capture = (at: number, named = true): Step => ({ do: "capture", content: at, named });
const resolve = (pick: number, deletes = true): Step => ({ do: "resolve", pick, deletes });
const wait = (ms: number): Step => ({ do: "wait", ms });

const examples: [Step[]][] = [
  // Three captures of the same bytes: the first handle, which names the content, is deleted first,
  // and the bytes stay until the last is.
  [[capture(3), capture(3), capture(3, false), resolve(0), resolve(1), wait(100), capture(0)]],
  // Unnamed captures fill the store: the next is refused for them until the grace has passed.
  [[capture(3, false), capture(4, false), capture(2, false), capture(1, false), wait(100), capture(1, false)]],
  // Named captures fill it: the next is refused for pending actions until one resolves.
  [[capture(3), capture(4), capture(2), capture(1), resolve(0), capture(1)]],
  // An abandoned capture shares its bytes with a live one, and the sweep takes only its handle.
  [[capture(5, false), capture(5), wait(100), capture(3), resolve(1), capture(4)]],
];

it("matches a model of the store after every capture, resolution and sweep", async () => {
  // Each refusal is logged, hundreds over the runs.
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  const errored = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 40, size: "max" }), replay),
      { ...PROPERTY_RUN_OPTIONS, numRuns: 500, examples });
  } finally {
    warned.mockRestore();
    errored.mockRestore();
  }
}, 120_000);
