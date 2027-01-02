/**
 * What a connection does around one file's queued changes, the editor's own definitions apart:
 * showing them to reads, preparing one at a time, holding each to the size of one stored value,
 * applying them in the order they were queued, and saying when a rejection undoes what later ones
 * were built on.
 */

import type { ActionJournal, JournalEntry, TaggedAction } from "@gadgets/gatekeeper-kit/actions";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import { jsonLength } from "./json-length";
import { ReadGate } from "./read-gate";

/** The most a queued change may hold: one Durable Object KV value holds at most 128 KiB. */
export const MAX_CHANGE_BYTES = 100 * 1024;

/** Throws if `value` would not fit in the one storage value a queued change is. */
export function checkQueuedSize(value: unknown, maxBytes = MAX_CHANGE_BYTES): void {
  // Storage serializes a string holding any non-Latin-1 character at two bytes a unit.
  let bytes = jsonLength(value) * 2;
  if (bytes > maxBytes) {
    throw new Error(`This change is too large to queue (${bytes} bytes, limit ${maxBytes}). ` +
      "Split it up.");
  }
}

/** How one file's changes are found in a journal, and how a refusal names them. */
export type QueuedChangesOptions<A, C> = {
  /** The connection's journal, which this only reads. */
  journal: Pick<ActionJournal<A>, "get" | "listPending" | "listUndecided">;
  /**
   * The file's change a record holds, as its editor sees it, or `undefined` for a record that is
   * not one of the file's changes.
   */
  select(action: A): C | undefined;
  /** The refusal of an approval while change `earlier` of the same file still waits before it. */
  outOfOrder(earlier: number): string;
  /** The most one change may hold, by {@link checkQueuedSize}'s estimate. */
  maxChangeBytes?: number;
};

/**
 * One file's queued changes, kept by its connection for as long as the connection is active: a
 * second object for the same file would not share its gate or its lane.
 *
 * Reads replay the changes still awaiting a decision over what the provider returns, and may
 * overlap each other but not a change being applied or rejected, or a change committed mid-read
 * would show twice. One change is prepared at a time, since each is checked against the
 * simulation it extends; a change takes its turn in the call, before its first await, and keeps
 * it until its submission is answered, so changes sent together are queued in the order they were
 * sent.
 */
export class QueuedChanges<A, C = A> {
  #options: QueuedChangesOptions<A, C>;
  #reads = new ReadGate();
  #preparing = new SerialTaskQueue();
  #inPreparation = 0;

  constructor(options: QueuedChangesOptions<A, C>) {
    this.#options = options;
  }

  /**
   * Runs `read` with the file's changes awaiting a decision, oldest first, while none is being
   * applied or rejected. A claimed change is not among them: it cannot be mid-apply when a read
   * runs, so an activation died applying it, and whether the provider has it is unknown.
   */
  snapshot<T>(read: (pending: readonly JournalEntry<C>[]) => Promise<T>): Promise<T> {
    return this.#reads.read(() => read(this.#mine(this.#options.journal.listUndecided())));
  }

  /**
   * Runs `prepare` while no other change to the file is being prepared, refuses a change too large
   * to store, and hands it to `submit` before the next one is prepared.
   */
  queue<P, T>(
    prepare: () => Promise<{ payload: P; result: T }>,
    submit: (payload: P) => Promise<unknown>,
  ): Promise<T> {
    this.#inPreparation++;
    return this.#preparing.run(async () => {
      let { payload, result } = await prepare();
      checkQueuedSize(payload, this.#options.maxChangeBytes);
      await submit(payload);
      return result;
    }).finally(() => this.#inPreparation--);
  }

  /**
   * Resolves once the changes sent before this have been queued, so that a read sent behind them
   * shows them. Never awaited from inside a turn, which would wait for itself.
   */
  afterTurns(): Promise<void> {
    return this.#preparing.run(() => {});
  }

  /**
   * The file's changes awaiting a decision, oldest first, read outside the gate: for a document,
   * whose reads overlap its approvals and are kept right by the write markers instead.
   */
  pending(): JournalEntry<C>[] {
    return this.#mine(this.#options.journal.listUndecided());
  }

  /**
   * Runs `body`, which applies change `actionId`, once reads in progress have settled. Each change
   * was checked against those queued before it, so they apply in that order. A decided or failed
   * change is left to `body`, which answers it without a write.
   */
  apply(actionId: number, body: () => Promise<void>): Promise<void> {
    return this.#reads.resolve(async () => {
      let state = this.#options.journal.get(actionId)?.state;
      let earlier = (state === "staged" || state === "pending") &&
        this.#mine(this.#options.journal.listPending()).find(({ id }) => id < actionId);
      if (earlier) throw new Error(this.#options.outOfOrder(earlier.id));
      await body();
    });
  }

  /**
   * Runs `body`, which rejects change `actionId`, once reads in progress have settled, and asks for
   * a restart when the gadget read changes on top of it: it was shown, and later changes were
   * queued or are being prepared over it.
   */
  reject(actionId: number, body: () => Promise<void>): Promise<void | { restart?: boolean }> {
    return this.#reads.resolve(async () => {
      let pending = this.#mine(this.#options.journal.listPending());
      let shown = pending.some(({ id }) => id === actionId);
      let builtOn = pending.at(-1)?.id !== actionId || this.#inPreparation > 0;
      await body();
      if (shown && builtOn) return { restart: true };
    });
  }

  /** The file's changes among `entries`, as its editor sees them. */
  #mine(entries: readonly JournalEntry<A>[]): JournalEntry<C>[] {
    return entries.flatMap(({ id, action }) => {
      let change = this.#options.select(action);
      return change === undefined ? [] : [{ id, action: change }];
    });
  }
}

/** What a session needs of its gatekeeper to show and queue changes, `Actions` giving each kind's payload. */
export type ChangeQueue<Actions> = {
  /**
   * Runs `read` with the changes awaiting a decision, oldest first, while none is being applied
   * or rejected: see {@link QueuedChanges.snapshot}.
   */
  snapshot<T>(read: (pending: readonly JournalEntry<TaggedAction<Actions>>[]) => Promise<T>): Promise<T>;
  /**
   * Runs `prepare` while no other change is being prepared, then queues the change it returns for
   * approval. A change is checked against the simulation it extends, so two at once could each
   * pass against a state the other invalidates.
   */
  queue<K extends keyof Actions, T>(
    kind: K, prepare: () => Promise<{ payload: Actions[K]; result: T }>,
  ): Promise<T>;
};

/** The queue of a file nothing can be queued against, which refuses with `refusal`. */
export function noChanges<Actions>(refusal: string): ChangeQueue<Actions> {
  return { snapshot: read => read([]), queue: () => Promise.reject(new Error(refusal)) };
}

/**
 * Why a queued change cannot apply to the file as it now is. Its message is a lowercase clause,
 * which callers prefix with the change it is about.
 */
export class ChangeConflict extends Error {}

/** What a read fetched with queued changes made on it, and the first that no longer applies. */
export type Replayed<State, C> = { entity: State; stopped?: { record: C; reason: string } };

/**
 * Replays `changes`, oldest first, stopping at the first that no longer applies. `begin` copies
 * what a read fetched and returns the copy, which `apply` changes in place: nothing is copied for
 * each change. `apply` throws `ChangeConflict` for a change that does not apply. A batch may have
 * written a part of itself by then, so the changes before it are made again on another copy.
 */
export function replayInPlace<State, C>(
  changes: readonly C[], begin: () => { entity: State; apply(change: C): void },
): Replayed<State, C> {
  let { entity, apply } = begin();
  for (let [i, record] of changes.entries()) {
    try {
      apply(record);
    } catch (error) {
      if (!(error instanceof ChangeConflict)) throw error;
      let before = begin();
      for (let earlier of changes.slice(0, i)) before.apply(earlier);
      return { entity: before.entity, stopped: { record, reason: error.message } };
    }
  }
  return { entity };
}

/** The reason a read shows only some queued changes: the first that no longer applies. */
export function conflictReason({ record, reason }: { record: { id: number }; reason: string }): string {
  return `Queued change ${record.id} no longer applies, so it and the changes queued after it are ` +
    `not shown: ${reason}.`;
}
