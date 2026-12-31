import { describe, expect, it, vi } from "vitest";
import type { ApprovalQueue, GitCache } from "@gadgets/workshop-shared/gatekeeper";
import type { RpcStub } from "cloudflare:workers";
import {
  ActionApplyError,
  type FencePolicy,
  ActionOutcomeUnknownError,
  ActionJournal,
  APPLY_OUTCOME_UNKNOWN_MESSAGE,
  defineActions,
  stageAction,
  type ActionContext,
  type ActionDefinition,
  type ActionJournalKv,
  type ActionPresentation,
  type ActionSubmitter,
  type ResolveOutcome,
  type TaggedAction,
} from "../src/actions";
import type { CredentialRead } from "../src/credentials";
import { fakeKv } from "./fake-kv";

function makeKv() {
  const kv = fakeKv();
  return kv satisfies ActionJournalKv;
}

type Sql = { sql: string; rows?: number };

const presentation = { title: "Run SQL", description: "…", implementsRevert: false };

// The kind and verdict every definition declares, for definitions whose tests are about neither.
const policy = { kind: { tag: "sql", label: "Run SQL" }, autoApprovable: false };

// Keep recorded submissions typed to the real RPC signature.
function submitSpy() {
  return vi.fn<ApprovalQueue["submitAction"]>(async () => {});
}

function fakeQueue(submitAction = submitSpy()): ActionSubmitter {
  return { submitAction };
}

describe("ActionJournal", () => {
  it("allocates sequential ids and lists only submitted actions, ordered numerically", () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending" });

    const ids = Array.from({ length: 10 }, (_, index) => journal.allocate({ sql: `q${index}` }));
    expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(journal.listPending()).toEqual([]);

    // Submitting exactly 10 and 2 tests both halves at once. The eight left staged must not appear,
    // and the lexicographic key scan reaches `…:10` before `…:2` -- see `fake-kv.ts`, whose `list`
    // reproduces the real scan order instead of replaying insertion order. So without the numeric
    // sort in `listPending` this expectation is [10, 2].
    journal.markSubmitted(10);
    journal.markSubmitted(2);
    expect(journal.listPending().map(({ id }) => id)).toEqual([2, 10]);
  });

  it("refuses to stage over a live id, which a port of a last-issued counter would reissue", () => {
    const kv = makeKv();
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending" });
    const id = journal.allocate({ sql: "live" });
    // A last-issued convention stores the id it just returned, not the next unused one.
    kv.put("pending:nextActionId", id);

    expect(() => journal.allocate({ sql: "clobber" })).toThrow(/next unused id/);
    expect(journal.get(id)).toEqual({ state: "staged", action: { sql: "live" } });
  });

  it("refuses to stage over a legacy row its upgrade hook cannot convert", () => {
    const kv = makeKv();
    kv.put("pending:action:1", "opaque legacy row");
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending" });

    expect(() => journal.allocate({ sql: "clobber" })).toThrow(/next unused id/);
    expect(kv.get("pending:action:1")).toBe("opaque legacy row");
  });

  it("refuses to stage over a retired id, whose applied memory would swallow the new apply", () => {
    const kv = makeKv();
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending" });
    const id = journal.allocate({ sql: "applied" });
    journal.markSubmitted(id);
    journal.retire(id);
    kv.put("pending:nextActionId", id);

    expect(() => journal.allocate({ sql: "clobber" })).toThrow(/next unused id/);
  });

  it("remembers retired ids within the prunable allowance, and forgets the oldest past it", () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending", maxPending: 1 });
    const ids = ["a", "b", "c"].map(sql => {
      const id = journal.allocate({ sql });
      journal.markSubmitted(id);
      journal.retire(id);
      return id;
    });

    expect(journal.get(ids[2]!)).toBeUndefined();
    expect(ids.map(id => journal.wasApplied(id))).toEqual([false, true, true]);
  });

  it("resolves a staged record, and keeps its id counter out of the record keyspace", () => {
    const kv = makeKv();
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending" });
    const id = journal.allocate({ sql: "staged" });

    expect(journal.get(id)).toEqual({ state: "staged", action: { sql: "staged" } });
    expect(journal.listPending()).toEqual([]);
    // Load-bearing literals: the defaults are the keys the ported gatekeepers already wrote, so a
    // port that passes no key options keeps reading its live records. `keys()` is sorted, so this
    // asserts the whole keyspace regardless of write order.
    expect(kv.keys()).toEqual([`pending:action:${id}`, "pending:nextActionId"]);
  });

  it("moves a retained record out of the pending scan while keeping it findable", () => {
    const kv = makeKv();
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending" });
    const retained = journal.allocate({ sql: "applied" });
    const pending = journal.allocate({ sql: "waiting" });
    journal.markSubmitted(retained);
    journal.markSubmitted(pending);

    journal.retain(retained, { sql: "applied", rows: 3 });

    expect(journal.listPending()).toEqual([{ id: pending, action: { sql: "waiting" } }]);
    expect(journal.get(retained)).toEqual({ state: "applied", action: { sql: "applied", rows: 3 } });
    expect(journal.isRetained(retained)).toBe(true);
    expect(journal.isRetained(pending)).toBe(false);
    // The record left the scanned prefix entirely, so pending scans stay bounded.
    expect(kv.keys().filter(key => key.startsWith("pending:action:"))).toEqual([
      `pending:action:${pending}`,
    ]);

    journal.remove(retained);
    expect(journal.get(retained)).toBeUndefined();
  });

  it("enumerates retained actions in storage-bounded resumable pages", () => {
    const kv = makeKv();
    const scan = vi.spyOn(kv, "list");
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending" });
    const ids = ["one", "two", "three"].map(sql => {
      const id = journal.allocate({ sql });
      journal.retain(id);
      return id;
    });
    // A malformed/non-applied row still consumes storage's limit. The cursor must advance past it
    // rather than claiming this sparse page exhausted the retained tier.
    kv.put(`retained:pending:action:${ids[1]}`,
      { v: 2, state: "pending", action: { sql: "not retained" } });
    scan.mockClear();

    const first = journal.listRetained({ limit: 2 });
    expect(first.entries).toEqual([{ id: ids[0], action: { sql: "one" } }]);
    expect(first.nextCursor).toBe(`retained:pending:action:${ids[1]}`);
    expect(scan).toHaveBeenNthCalledWith(1,
      { prefix: "retained:pending:action:", limit: 2 });

    expect(journal.listRetained({ limit: 2, cursor: first.nextCursor })).toEqual({
      entries: [{ id: ids[2], action: { sql: "three" } }],
    });
    expect(scan).toHaveBeenNthCalledWith(2, {
      prefix: "retained:pending:action:",
      startAfter: first.nextCursor,
      limit: 2,
    });
  });

  it("finishes the delete of a retained row whose retire only got to the tombstone", () => {
    // `retire` writes the tombstone first, so a throwing delete leaves the row behind. Returning
    // it would hand a consumer a finished action twice, so the scan retires it instead.
    const kv = makeKv();
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending" });
    const id = journal.allocate({ sql: "one" });
    journal.retain(id);
    const failing = new ActionJournal<Sql>({
      ...kv,
      delete: key => { if (key.startsWith("retained:")) throw new Error("storage unavailable"); },
    }, { namespace: "pending" });

    expect(() => failing.retire(id)).toThrow("storage unavailable");

    expect(journal.wasApplied(id)).toBe(true);
    expect(journal.listRetained({ limit: 10 }).entries).toEqual([]);
    // The scan finished the interrupted delete, so omitting the row no longer depends on its id
    // surviving the bounded tombstone memory.
    expect(journal.isRetained(id)).toBe(false);
  });

  it("sends a port's own versioned rows through upgradeRecord rather than reading them as kit records", () => {
    // `legacyKeys` points the journal at rows the port already wrote, and `v: 1` is what any prior
    // scheme most likely stamped them with. Reading one as a kit record yields a stateless row
    // that holds a pending slot no approval can clear.
    const kv = makeKv();
    kv.put("legacy:rec:7", { v: 1, sql: "the port's own schema" });
    const journal = new ActionJournal<Sql>(kv, {
      legacyKeys: { nextIdKey: "legacy:next", recordPrefix: "legacy:rec:" },
      upgradeRecord: raw => ({ sql: (raw as { sql: string }).sql }),
    });

    expect(journal.get(7)).toEqual({ state: "pending", action: { sql: "the port's own schema" } });
    expect(journal.listPending()).toEqual([{ id: 7, action: { sql: "the port's own schema" } }]);
  });

  it("keeps the applied record when the pending one cannot be deleted", () => {
    // A throw does not roll back the implicit transaction, so write order decides what an
    // interrupted retain leaves. Deleting first would lose the record for an applied action.
    const kv = makeKv();
    const failing: ActionJournalKv = {
      ...kv,
      delete: key => { throw new Error(`storage unavailable: ${key}`); },
    };
    const journal = new ActionJournal<Sql>(failing, { namespace: "pending" });
    const id = journal.allocate({ sql: "applied" });
    journal.markSubmitted(id);

    expect(() => journal.retain(id, { sql: "applied", rows: 3 })).toThrow("storage unavailable");

    // In both tiers, and every reader must resolve that in the retained tier's favour: the applied
    // record carries the artifacts a revert hook reads back, and simulating the stale pending copy
    // would project an effect the provider has already made real.
    expect(journal.isRetained(id)).toBe(true);
    expect(journal.get(id)).toEqual({ state: "applied", action: { sql: "applied", rows: 3 } });
    expect(journal.listPending()).toEqual([]);
    expect(kv.get(`retained:pending:action:${id}`)).toBeDefined();

    // Including the cap: the record is applied, so it must not hold a pending slot for good.
    const capped = new ActionJournal<Sql>(kv, { namespace: "pending", maxPending: 1 });
    expect(capped.allocate({ sql: "next" })).toBe(id + 1);
  });

  it("ignores a scanned key whose suffix is not the id it would coerce to", () => {
    const kv = makeKv();
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending", maxPending: 2 });
    const id = journal.allocate({ sql: "one" });
    journal.markSubmitted(id);

    // A legacy keyspace a port pointed `recordPrefix` at. `Number("01")` is 1, so coercing would
    // alias the live record: the capacity scan would count it, and `remove(1)` would delete the
    // wrong key. `1e3` and a bare prefix are the same class of coercion.
    for (const suffix of ["01", "1e3", "", " 2", "0"]) {
      kv.put(`pending:action:${suffix}`, { v: 2, state: "pending", action: { sql: suffix } });
    }

    expect(journal.listPending()).toEqual([{ id, action: { sql: "one" } }]);
    // One real pending record against a cap of two, so the foreign keys were not counted.
    expect(journal.allocate({ sql: "two" })).toBe(id + 1);
  });

  it("never prunes a staged record whose applied copy is retained", () => {
    // An auto-approval can apply and retain while `submitAction` is still in flight, so the stale
    // source left by an interrupted `retain` is staged, not pending.
    const kv = makeKv();
    const failing: ActionJournalKv = {
      ...kv,
      delete: key => { throw new Error(`storage unavailable: ${key}`); },
    };
    const id = new ActionJournal<Sql>(failing, { namespace: "pending" }).allocate({ sql: "applied" });
    expect(() => new ActionJournal<Sql>(failing, { namespace: "pending" }).retain(id, { sql: "applied", rows: 3 }))
      .toThrow("storage unavailable");

    // Enough staged records to force pruning; the retained one must not be among the casualties.
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending", maxPending: 1 });
    journal.allocate({ sql: "second" });
    journal.allocate({ sql: "third" });

    expect(journal.isRetained(id)).toBe(true);
    expect(journal.get(id)).toEqual({ state: "applied", action: { sql: "applied", rows: 3 } });
  });

  it("reads records written before the journal existed", () => {
    const kv = makeKv();
    // github's record shape exactly: indistinguishable from a current one by fields or by state
    // values, so only the absent version marker can route it to the upgrader.
    kv.put("pending:action:7", { action: { statement: "legacy" }, state: "pending" });
    const journal = new ActionJournal<Sql>(kv, {
      namespace: "pending",
      // The shape this gatekeeper wrote before it had a journal; unvalidatable by construction.
      upgradeRecord: raw => ({ sql: (raw as { action: { statement: string } }).action.statement }),
    });

    expect(journal.get(7)).toEqual({ state: "pending", action: { sql: "legacy" } });
    expect(journal.listPending()).toEqual([{ id: 7, action: { sql: "legacy" } }]);
  });

  it("leaves a record alone once it has been resolved mid-submission", () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending" });
    const id = journal.allocate({ sql: "one" });

    // An auto-approval can apply and retain the record while submitAction is still in flight.
    journal.retain(id);
    journal.markSubmitted(id);
    expect(journal.get(id)).toEqual({ state: "applied", action: { sql: "one" } });

    journal.rollbackSubmission(id);
    expect(journal.get(id)).toBeDefined();
  });

  it("refuses overlapping keyspaces a port could pass by hand", () => {
    const legacy = (nextIdKey: string, recordPrefix: string) =>
      () => new ActionJournal(makeKv(), { legacyKeys: { nextIdKey, recordPrefix } });
    expect(legacy("pending:nextActionId", "")).toThrow(/must not be empty/);
    expect(legacy("action:1", "action:")).toThrow(/overlaps a record prefix/);
    expect(legacy("retained:pending:action:1", "pending:action:"))
      .toThrow(/overlaps a record prefix/);
    expect(legacy("pending:nextActionId", "retained:")).toThrow(/its own retained tier/);
  });

  it("refuses a namespace that could forge a key boundary", () => {
    // A derived key is `<namespace>:action:<id>`; a separator in the namespace itself would let
    // one journal's records fall inside another's prefix scan.
    for (const namespace of ["", "has space", "has:colon", "retained:pending"]) {
      expect(() => new ActionJournal(makeKv(), { namespace }))
        .toThrow(/must match/);
    }
  });

  it("refuses a namespace that lands its records inside observer storage", () => {
    // `observer:action:1` comes back from the observer scan as a stored verifier, and
    // `observer-withhold-fence:action:1` reads as an owner-only read nothing will ever settle.
    for (const namespace of ["observer", "observer-attempt", "observer-nonce",
      "observer-withhold-fence", "observer-withhold-latch"]) {
      expect(() => new ActionJournal(makeKv(), { namespace }))
        .toThrow(/overlap the reserved observer prefix/);
    }
    expect(() => new ActionJournal(makeKv(), { namespace: "observations" })).not.toThrow();
  });

  it("keeps two namespaces over one storage from sharing ids, records, or capacity", () => {
    const kv = makeKv();
    const calendar = new ActionJournal<Sql>(kv, { namespace: "calendar", maxPending: 1 });
    const mail = new ActionJournal<Sql>(kv, { namespace: "mail", maxPending: 1 });

    const first = calendar.allocate({ sql: "invite" });
    // Its own id sequence, its own record, and its own capacity: the shared cap would have thrown.
    expect(mail.allocate({ sql: "draft" })).toBe(first);
    expect(mail.get(first)).toEqual({ state: "staged", action: { sql: "draft" } });
    expect(calendar.get(first)).toEqual({ state: "staged", action: { sql: "invite" } });
  });

  it("refuses a pending cap that would disable itself", () => {
    // `NaN` fails every comparison the cap appears in, so it silently removes the bound; zero and
    // below refuse the first allocation instead of the last.
    for (const maxPending of [Number.NaN, Infinity, 0, -1, 1.5]) {
      expect(() => new ActionJournal(makeKv(), { namespace: "pending", maxPending }))
        .toThrow(/maxPending must be a positive safe integer/);
    }
  });

  it("refuses a retained-page limit that would disable its storage bound", () => {
    const journal = new ActionJournal(makeKv(), { namespace: "pending" });
    for (const limit of [Number.NaN, Infinity, 0, -1, 1.5]) {
      expect(() => journal.listRetained({ limit }))
        .toThrow(/limit must be a positive safe integer/);
    }
  });

  it("projects a claimed record but stops projecting a failed one", () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending" });
    const [pending, claimed, failed] = [1, 2, 3].map(n => journal.allocate({ sql: `q${n}` }));
    for (const id of [pending, claimed, failed]) journal.markSubmitted(id);

    journal.markClaimed(claimed);
    journal.markFailed(failed, "the provider rejected the statement");

    // An in-flight dispatch is still part of the world a read simulates; a terminal failure is not.
    expect(journal.listPending().map(({ id }) => id)).toEqual([pending, claimed]);
    expect(journal.get(claimed)).toEqual({ state: "claimed", action: { sql: "q2" } });
    expect(journal.get(failed)).toEqual({
      state: "failed",
      action: { sql: "q3" },
      error: "the provider rejected the statement",
    });
  });

  it("excludes a claimed record from the decisions a resolution may still retire", () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending" });
    const staged = journal.allocate({ sql: "staged" });
    const pending = journal.allocate({ sql: "pending" });
    const claimed = journal.allocate({ sql: "claimed" });
    for (const id of [pending, claimed]) journal.markSubmitted(id);
    journal.markClaimed(claimed);

    // A claim's outcome is unknown, so it is simulated but never retired; a staged record is not
    // yet the overseer's, so it is neither -- while still being there to resolve.
    expect(journal.listPending().map(({ id }) => id)).toEqual([pending, claimed]);
    expect(journal.listUndecided().map(({ id }) => id)).toEqual([pending]);
    expect(journal.get(staged)?.state).toBe("staged");
  });

  it("lists a staged record among those not yet settled, with pending and claimed ones", () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending" });
    const staged = journal.allocate({ sql: "staged" });
    const pending = journal.allocate({ sql: "pending" });
    const claimed = journal.allocate({ sql: "claimed" });
    const failed = journal.allocate({ sql: "failed" });
    const applied = journal.allocate({ sql: "applied" });
    for (const id of [pending, claimed]) journal.markSubmitted(id);
    journal.markClaimed(claimed);
    journal.markFailed(failed, "the provider rejected the statement");
    journal.retain(applied);

    // What a staged record names must outlive its submission, which the overseer can resolve
    // before it returns.
    expect(journal.listUnsettled().map(({ id }) => id)).toEqual([staged, pending, claimed]);
  });

  it("never moves a record out of a state it has already settled in", () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending" });
    const applied = journal.allocate({ sql: "applied" });
    const failed = journal.allocate({ sql: "failed" });
    journal.retain(applied);
    journal.markFailed(failed, "first answer");

    journal.markClaimed(applied);
    journal.restorePending(failed);
    journal.markFailed(failed, "second answer");
    journal.markFailed(404, "no such record");

    expect(journal.get(applied)).toEqual({ state: "applied", action: { sql: "applied" } });
    // The stored answer is the one the user was already shown, not whatever arrived later.
    expect(journal.get(failed))
      .toEqual({ state: "failed", action: { sql: "failed" }, error: "first answer" });
    expect(journal.get(404)).toBeUndefined();
  });

  it("refuses to allocate past the pending cap, and lets a failure be cleared", () => {
    const kv = makeKv();
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending", maxPending: 2 });
    const first = journal.allocate({ sql: "one" });
    const second = journal.allocate({ sql: "two" });
    journal.markSubmitted(first);
    journal.markSubmitted(second);

    expect(() => journal.allocate({ sql: "three" })).toThrow(/Too many pending actions/);
    // Nothing was written, so the refused allocation did not consume an id either.
    expect(kv.keys()).toEqual([`pending:action:${first}`, `pending:action:${second}`,
      "pending:nextActionId"]);

    // A failed record does not count: rejecting it is how it is cleared, so counting it would
    // wedge the queue for a user with nothing left to approve.
    journal.markFailed(second, "the provider rejected the statement");
    expect(journal.allocate({ sql: "three" })).toBe(3);
  });

  it("caps unresolved actions at 50 by default", () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending" });
    for (let attempt = 1; attempt <= 50; attempt += 1) {
      journal.markSubmitted(journal.allocate({ sql: `q${attempt}` }));
    }

    expect(() => journal.allocate({ sql: "q51" })).toThrow(/Too many pending actions/);
  });

  it("neither counts nor keeps staged records a submission never delivered", () => {
    // A staged record never reached the overseer, so no approval queue entry can clear it; counted,
    // a crash between `allocate` and `submitAction` would wedge this resource for good.
    const kv = makeKv();
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending", maxPending: 2 });
    for (const sql of ["one", "two", "three", "four", "five"]) journal.allocate({ sql });

    expect(journal.allocate({ sql: "six" })).toBe(6);
    // Bounded like the failures, since they share the scanned prefix: the oldest is dropped.
    expect(kv.keys().filter(key => key.startsWith("pending:action:")))
      .toEqual(["pending:action:2", "pending:action:3", "pending:action:4",
        "pending:action:5", "pending:action:6"]);
  });

  it("never lets terminal failures block a new action", () => {
    // Why they get their own bound: counted against the cap, a run of provider failures would stop
    // the agent staging anything until the user cleared them by hand.
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending", maxPending: 2 });
    for (let attempt = 1; attempt <= 50; attempt += 1) {
      journal.markFailed(journal.allocate({ sql: `q${attempt}` }), "terminal");
    }

    expect(() => journal.allocate({ sql: "still works" })).not.toThrow();
  });

  it("bounds the terminal failures accumulating beside the pending records", () => {
    // Failures are excluded from the cap but live under the scanned prefix, so unbounded they would
    // make every later allocation and every simulation scan progressively more expensive.
    const kv = makeKv();
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending", maxPending: 2 });
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      journal.markFailed(journal.allocate({ sql: `q${attempt}` }), "terminal");
    }

    // The newest survive: the oldest is the one the user is least likely to still be looking at.
    expect(kv.keys().filter(key => key.startsWith("pending:action:")))
      .toEqual(["pending:action:16", "pending:action:17", "pending:action:18",
        "pending:action:19", "pending:action:20"]);
    expect(journal.get(20)?.error).toBe("terminal");
    expect(journal.get(15)).toBeUndefined();
  });

  it("prunes nothing while the prunable records are under their bound", () => {
    // An unclamped excess drops records while the bound is not even reached, since a negative
    // `slice` end counts back from the array's own length.
    const kv = makeKv();
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending", maxPending: 4 });
    for (let attempt = 1; attempt <= 7; attempt += 1) {
      journal.markFailed(journal.allocate({ sql: `q${attempt}` }), "terminal");
    }
    journal.allocate({ sql: "the allocation that scans all seven" });

    expect([1, 2, 3, 4, 5, 6, 7].map(id => journal.get(id)?.error))
      .toEqual(Array.from({ length: 7 }, () => "terminal"));
  });

  it("drops a stranded staged record before a failure that explains itself", () => {
    const kv = makeKv();
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending", maxPending: 1 });
    journal.markFailed(journal.allocate({ sql: "explained" }), "terminal");
    journal.allocate({ sql: "never submitted" });
    journal.allocate({ sql: "never submitted either" });
    journal.allocate({ sql: "the allocation that forces a prune" });

    // Oldest-first across the whole prefix would take the failure instead.
    expect(journal.get(1)?.error).toBe("terminal");
    expect(journal.get(2)).toBeUndefined();
  });

  it("blocks on an undispatched failure rather than pruning the cleanup it owes", () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending", maxPending: 1 });
    const owed = journal.allocate({ sql: "owed" });
    journal.markFailed(owed, "no handler ran", { undispatched: true });

    // Discarding the record would strand what staging set up, since only a rejection releases it.
    // Holding a slot is recoverable: the user rejects it, and that runs the cleanup.
    expect(() => journal.allocate({ sql: "next" })).toThrow(/Too many pending actions/);
    journal.remove(owed);
    expect(journal.allocate({ sql: "next" })).toBeGreaterThan(owed);
  });

  it("blocks on an unknown outcome rather than pruning the provider warning", () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending", maxPending: 1 });
    const uncertain = journal.allocate({ sql: "maybe ran" });
    journal.markFailed(uncertain, "the request timed out", { outcome: "unknown" });

    // An ordinary terminal failure is prunable; this one is the only record saying the provider
    // may already have changed, so it holds a slot until the user clears it.
    expect(() => journal.allocate({ sql: "next" })).toThrow(/Too many pending actions/);
    journal.remove(uncertain);
    expect(journal.allocate({ sql: "next" })).toBeGreaterThan(uncertain);
  });

  it("never prunes an unknown outcome, however many prunable failures pile up beside it", () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending", maxPending: 2 });
    const uncertain = journal.allocate({ sql: "maybe ran" });
    journal.markFailed(uncertain, "the request timed out", { outcome: "unknown" });
    // Well past the prunable bound of `2 x maxPending`, which evicts oldest-first.
    for (let index = 0; index < 12; index++) {
      const id = journal.allocate({ sql: `failure ${index}` });
      journal.markFailed(id, "provider refused");
    }

    expect(journal.get(uncertain)).toMatchObject({ state: "failed", outcome: "unknown" });
  });

  it("answers for a failed record whose reason storage lost", () => {
    const kv = makeKv();
    const journal = new ActionJournal<Sql>(kv, { namespace: "pending" });
    const id = journal.allocate({ sql: "one" });
    kv.put(`pending:action:${id}`, { v: 2, state: "failed", action: { sql: "one" } });

    // The type promises a failed record carries its reason; the storage boundary keeps that true.
    expect(journal.get(id)?.error).toBe("This action failed, and the reason was not recorded.");
  });

  it("refuses to retain a terminal failure, which would drop the reason it answers with", () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending" });
    const id = journal.allocate({ sql: "one" });
    journal.markFailed(id, "the provider refused");

    journal.retain(id);

    expect(journal.isRetained(id)).toBe(false);
    expect(journal.get(id)).toEqual({
      state: "failed", action: { sql: "one" }, error: "the provider refused",
    });
  });

  it("bounds a stored failure reason, so the rewrite cannot outgrow the value limit", () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending" });
    const id = journal.allocate({ sql: "one" });

    journal.markFailed(id, "x".repeat(50_000));

    const { error } = journal.get(id) ?? {};
    expect(error).toHaveLength(1025);
    expect(error?.endsWith("\u2026")).toBe(true);
  });
});

describe("stageAction", () => {
  const description = { ...presentation, autoApprovable: false };

  it("submits the allocated id, then marks the action pending", async () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending" });
    const submitAction = submitSpy();

    const id = await stageAction(journal, fakeQueue(submitAction), { sql: "one" }, description);

    expect(submitAction).toHaveBeenCalledWith(id, description);
    expect(journal.listPending()).toEqual([{ id, action: { sql: "one" } }]);
  });

  it("rolls the record back when submission fails", async () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending" });
    const submitAction = vi.fn<ApprovalQueue["submitAction"]>(async () => {
      throw new Error("queue unavailable");
    });

    await expect(stageAction(journal, fakeQueue(submitAction), { sql: "one" }, description))
      .rejects.toThrow("queue unavailable");
    expect(journal.get(1)).toBeUndefined();
    expect(journal.listPending()).toEqual([]);
  });

  it("reports success when only the reply to an auto-approved submission was lost", async () => {
    // The overseer applied and retained the action inside submitAction, then the RPC rejected.
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending" });
    const submitAction = vi.fn<ApprovalQueue["submitAction"]>(async submitted => {
      journal.retain(submitted);
      throw new Error("session torn down");
    });

    const id = await stageAction(journal, fakeQueue(submitAction), { sql: "one" }, description);
    expect(journal.get(id)).toEqual({ state: "applied", action: { sql: "one" } });
  });

  it("reports success when a non-retaining auto-approval consumed the record mid-submission", async () => {
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending" });
    const submitAction = vi.fn<ApprovalQueue["submitAction"]>(async submitted => {
      journal.remove(submitted);
      throw new Error("session torn down");
    });

    // A gone record is a resolved one: nothing but a resolution removes it mid-submission.
    const id = await stageAction(journal, fakeQueue(submitAction), { sql: "one" }, description);
    expect(journal.get(id)).toBeUndefined();
    expect(journal.listPending()).toEqual([]);
  });

  it("serializes direct concurrent callers, so the prune cannot take a record mid-flight", async () => {
    // Unserialized, these stages would all hold staged records open at once and the last one's
    // capacity prune would delete the oldest -- an approval with no journal record behind it.
    const journal = new ActionJournal<Sql>(makeKv(), { namespace: "pending", maxPending: 1 });
    const submitAction = submitSpy();
    const queue = fakeQueue(submitAction);

    const results = await Promise.allSettled(
      ["a", "b", "c", "d"].map(sql => stageAction(journal, queue, { sql }, description)));

    // One staged and submitted; the rest refused at capacity. Nothing reported success for a
    // record that no longer exists.
    const staged = results.filter(result => result.status === "fulfilled");
    expect(staged).toHaveLength(1);
    for (const result of staged) expect(journal.get(result.value)).toBeDefined();
    expect(submitAction).toHaveBeenCalledTimes(1);
    for (const result of results.filter(result => result.status === "rejected")) {
      expect(String(result.reason)).toMatch(/Too many pending/);
    }
  });
});

describe("defineActions", () => {
  type Actions = { execute: Sql; publish: { page: string } };
  type Host = { ran: string[] };

  function bind(overrides: {
    apply?: (payload: Sql, host: Host, ctx: ActionContext) => Promise<void | { action?: Sql }>;
    reject?: (payload: Sql, host: Host, ctx: ActionContext) => Promise<void>;
    describe?: (payload: Sql, host: Host) => ActionPresentation;
    retainApplied?: boolean;
    afterResolve?: (host: Host, outcome: ResolveOutcome) => void | Promise<void>;
    claimBeforeApply?: boolean;
    fence?: FencePolicy;
    maxPending?: number;
    /** Share one journal between two binds, which is how a dead activation is simulated. */
    journal?: ActionJournal<TaggedAction<Actions>>;
  } = {}) {
    const host: Host = { ran: [] };
    const outcomes: ResolveOutcome[] = [];
    const journal = overrides.journal
      ?? new ActionJournal<TaggedAction<Actions>>(makeKv(), { namespace: "pending", maxPending: overrides.maxPending });
    const set = defineActions<Host, Actions>({
      execute: {
        kind: { tag: "sql", label: "Run SQL" },
        autoApprovable: true,
        delivery: "continue-with-simulation",
        claimBeforeApply: overrides.claimBeforeApply,
        describe: overrides.describe ?? (() => presentation),
        apply: overrides.apply ?? (async (payload, target) => void target.ran.push(payload.sql)),
        reject: overrides.reject
          ?? (async (payload, target) => void target.ran.push(`rejected ${payload.sql}`)),
      },
      publish: {
        // Same tag as `execute`, so necessarily the same label: one tag is one approval group.
        kind: { tag: "sql", label: "Run SQL" },
        autoApprovable: false,
        delivery: "await-decision",
        describe: () => presentation,
        apply: async (payload, target) => void target.ran.push(payload.page),
      },
    }, {
      // Most tests here stage unfenced actions; the fence suite opts its own set into pinning.
      fence: overrides.fence ?? "none",
      retainApplied: overrides.retainApplied,
      afterResolve: overrides.afterResolve
        ?? ((_host, outcome) => void outcomes.push(outcome)),
    });
    return { host, journal, outcomes, actions: set.bind(journal, host) };
  }

  it("submits the declaration's policy beside the text its describe hook returned", async () => {
    const { actions, journal } = bind();
    const submitAction = submitSpy();

    const id = await actions.submit(fakeQueue(submitAction), "execute", { sql: "one" });

    expect(submitAction).toHaveBeenCalledWith(id, {
      ...presentation,
      actionKind: { tag: "sql", label: "Run SQL" },
      autoApprovable: true,
    });
    expect(journal.listPending()).toEqual([
      { id, action: { kind: "execute", payload: { sql: "one" } } },
    ]);
  });

  it("submits where its describe hook says the change shows, fitted to a focus", async () => {
    const submitted = async (location: { anchor: string; label: string }) => {
      const { actions } = bind({ describe: () => ({ ...presentation, location }) });
      const submitAction = submitSpy();
      await actions.submit(fakeQueue(submitAction), "execute", { sql: "one" });
      return submitAction.mock.lastCall![1].location;
    };

    expect(await submitted({ anchor: "part", label: "A part" })).toEqual({ anchor: "part", label: "A part" });
    // A name is cut to the longest label, at no half of a character.
    expect(await submitted({ anchor: "part", label: `${"a".repeat(119)}\u{1f4c4}b` }))
      .toEqual({ anchor: "part", label: "a".repeat(119) });
    expect(await submitted({ anchor: "part", label: "a".repeat(121) }))
      .toEqual({ anchor: "part", label: "a".repeat(120) });
    // An anchor that names nothing, one a focus cannot hold, or one a spot within the item could
    // not be told from, has none.
    expect(await submitted({ anchor: "", label: "A part" })).toBeUndefined();
    expect(await submitted({ anchor: "a".repeat(256), label: "A part" })).toBeDefined();
    expect(await submitted({ anchor: "a".repeat(257), label: "A part" })).toBeUndefined();
    expect(await submitted({ anchor: "a part", label: "A part" })).toBeUndefined();
  });

  it("journals the payload as submitted, not as the caller mutated it afterwards", async () => {
    // What the approver reads and what apply receives must be the same payload, so submit snapshots
    // it before its first await -- the caller's reference is live until the KV put otherwise.
    const { actions, journal } = bind({
      describe: payload => ({ ...presentation, description: payload.sql }),
    });
    const submitAction = submitSpy();

    const payload = { sql: "SELECT 1" };
    const submitting = actions.submit(fakeQueue(submitAction), "execute", payload);
    payload.sql = "DROP TABLE users";
    const id = await submitting;

    expect(submitAction).toHaveBeenCalledWith(
      id, expect.objectContaining({ description: "SELECT 1" }));
    expect(journal.get(id)?.action).toEqual({ kind: "execute", payload: { sql: "SELECT 1" } });
  });

  it("keeps a record an overseer callback proved delivered when the submission reply is lost", async () => {
    // An auto-approved apply can race the submitAction reply. The callback naming the id is proof
    // of receipt: it promotes the staged record, so a retryable failure leaves it pending -- and
    // the lost-reply rollback cannot take a record the overseer still holds.
    const { actions, journal } = bind({
      apply: async () => { throw new Error("provider unreachable"); },
    });
    const queue = fakeQueue(vi.fn<ApprovalQueue["submitAction"]>(async submitted => {
      await actions.apply(submitted).catch(() => {});
      throw new Error("session torn down");
    }));

    const id = await actions.submit(queue, "execute", { sql: "one" });
    expect(journal.get(id)?.state).toBe("pending");
    expect(journal.listPending().map(entry => entry.id)).toEqual([id]);
  });

  it("never prunes a record whose own submission is still in flight", async () => {
    // Staged records do not count against `maxPending`, so overlapping submissions pile up in the
    // prunable tier until the capacity scan drops the oldest -- one still awaiting its queue call.
    // `maxPending: 4` bounds that tier at 8, so the tenth concurrent stage is the first to prune.
    const { actions, journal } = bind({ maxPending: 4 });

    const settled = await Promise.allSettled(Array.from({ length: 12 }, (_, n) =>
      actions.submit(fakeQueue(), "execute", { sql: `q${n}` })));
    const accepted = settled.flatMap(r => (r.status === "fulfilled" ? [r.value] : []));

    expect(accepted.length).toBeGreaterThan(0);
    // A pruned record resolves as "Unknown pending action" despite the queue holding it.
    for (const id of accepted) expect(journal.get(id)).toBeDefined();
  });

  it("describes the payload the journal stores, so the text cannot drift from it", async () => {
    const { actions, journal } = bind({
      describe: payload => ({ ...presentation, description: `runs ${payload.sql}` }),
    });
    const submitAction = submitSpy();

    const id = await actions.submit(fakeQueue(submitAction), "execute", { sql: "select 1" });

    const [, sent] = submitAction.mock.calls[0]!;
    expect(sent.description).toBe("runs select 1");
    expect(journal.get(id)?.action).toEqual({ kind: "execute", payload: { sql: "select 1" } });
  });

  it("keeps a describe hook from overriding the delivery its definition declares", async () => {
    // A port reusing a fully typed `ActionDescription` here has to cast, and used to carry its
    // `awaitDecision` past `execute`'s declared `continue-with-simulation`.
    const { actions } = bind({
      describe: () => ({ ...presentation, awaitDecision: true, autoApprovable: false } as never),
    });
    const submitAction = submitSpy();

    const id = await actions.submit(fakeQueue(submitAction), "execute", { sql: "one" });

    expect(submitAction).toHaveBeenCalledWith(id, {
      ...presentation,
      actionKind: { tag: "sql", label: "Run SQL" },
      autoApprovable: true,
    });
  });

  it("forwards the commits a description declares, which scope the action's git cache", async () => {
    const { actions } = bind({
      describe: () => ({ ...presentation, pushedCommits: ["abc"] }),
    });
    const submitAction = submitSpy();

    const id = await actions.submit(fakeQueue(submitAction), "execute", { sql: "one" });

    expect(submitAction).toHaveBeenCalledWith(id, {
      ...presentation,
      pushedCommits: ["abc"],
      actionKind: { tag: "sql", label: "Run SQL" },
      autoApprovable: true,
    });
  });

  it("sends the commits described at staging time, not ones added while the lane was busy", async () => {
    // Staging serializes per journal, so a description built now reaches the queue only after the
    // submission ahead of it settles. A describe hook returning an array it still owns must not be
    // able to grow the push the approver sees inside that window.
    const commits = ["abc"];
    const { actions } = bind({ describe: () => ({ ...presentation, pushedCommits: commits }) });
    const blocking = Promise.withResolvers<void>();
    const submitAction = vi.fn<ApprovalQueue["submitAction"]>(async () => { await blocking.promise; });

    const queue = fakeQueue(submitAction);
    const first = actions.submit(queue, "execute", { sql: "one" });
    const second = actions.submit(queue, "execute", { sql: "two" });
    await vi.waitFor(() => expect(submitAction).toHaveBeenCalled());
    commits.push("def");
    blocking.resolve();
    await Promise.all([first, second]);

    for (const [, description] of submitAction.mock.calls) {
      expect(description.pushedCommits).toEqual(["abc"]);
    }
  });

  it("forwards only a true claim of completeness, and never for a push", async () => {
    const complete = bind({ describe: () => ({ ...presentation, descriptionIsComplete: true }) });
    const submitAction = submitSpy();

    const id = await complete.actions.submit(fakeQueue(submitAction), "execute", { sql: "one" });

    expect(submitAction).toHaveBeenCalledWith(id, {
      ...presentation,
      descriptionIsComplete: true,
      actionKind: { tag: "sql", label: "Run SQL" },
      autoApprovable: true,
    });

    // Absent, not `false`: the overseer reads presence as the gatekeeper vouching for the text,
    // so a hook that omits the claim and one that denies it must look the same on the wire.
    for (const describe of [() => presentation,
                            () => ({ ...presentation, descriptionIsComplete: false })]) {
      const { actions } = bind({ describe });
      const spy = submitSpy();
      await actions.submit(fakeQueue(spy), "execute", { sql: "one" });
      expect(Object.hasOwn(spy.mock.calls[0]![1], "descriptionIsComplete")).toBe(false);
    }

    // A push is never complete, whatever the hook claims: the approver sees commit ids, not the
    // content they carry.
    const pushing = bind({
      describe: () => ({ ...presentation, descriptionIsComplete: true, pushedCommits: ["abc"] }),
    });
    const pushSpy = submitSpy();
    const pushId = await pushing.actions.submit(fakeQueue(pushSpy), "execute", { sql: "one" });
    expect(pushSpy).toHaveBeenCalledWith(pushId, {
      ...presentation,
      pushedCommits: ["abc"],
      actionKind: { tag: "sql", label: "Run SQL" },
      autoApprovable: true,
    });
    expect(Object.hasOwn(pushSpy.mock.calls[0]![1], "descriptionIsComplete")).toBe(false);
  });

  it("forwards the description's fields, and puts no key on the wire when there are none", async () => {
    const fields = [{ label: "SQL", kind: "text" as const, value: "one", syntax: "sql" as const }];
    const withFields = bind({ describe: () => ({ ...presentation, fields }) });
    const submitAction = submitSpy();

    const id = await withFields.actions.submit(fakeQueue(submitAction), "execute", { sql: "one" });

    expect(submitAction).toHaveBeenCalledWith(id, {
      ...presentation,
      fields,
      actionKind: { tag: "sql", label: "Run SQL" },
      autoApprovable: true,
    });

    for (const describe of [() => presentation, () => ({ ...presentation, fields: [] })]) {
      const { actions } = bind({ describe });
      const spy = submitSpy();
      await actions.submit(fakeQueue(spy), "execute", { sql: "one" });
      expect(Object.hasOwn(spy.mock.calls[0]![1], "fields")).toBe(false);
    }
  });

  it("puts no pushedCommits key on the wire when the description declares none", async () => {
    // Absent, not `undefined`: the overseer reads presence as "this action pushes".
    const { actions } = bind();
    const submitAction = submitSpy();

    await actions.submit(fakeQueue(submitAction), "execute", { sql: "one" });

    expect(Object.hasOwn(submitAction.mock.calls[0]![1], "pushedCommits")).toBe(false);
  });

  it("declares the delivery hint the kind asked for, and no key when it did not", async () => {
    const { actions } = bind();
    const submitAction = submitSpy();
    const queue = fakeQueue(submitAction);

    // `publish` does not simulate its effect, so the agent must wait for the decision.
    await actions.submit(queue, "publish", { page: "p" });
    await actions.submit(queue, "execute", { sql: "one" });

    const [waiting, simulating] = submitAction.mock.calls.map(([, sent]) => sent);
    expect(waiting!.awaitDecision).toBe(true);
    // Absent, not `undefined`: the field is a hint the overseer reads as a declaration.
    expect(Object.hasOwn(simulating!, "awaitDecision")).toBe(false);
  });

  it("applies a record the overseer resolved before it was marked pending", async () => {
    const { actions, journal, host, outcomes } = bind();
    const id = journal.allocate({ kind: "execute", payload: { sql: "crash window" } });

    await actions.apply(id);
    expect(host.ran).toEqual(["crash window"]);
    expect(outcomes).toEqual(["applied"]);
  });

  it("refuses a set that declares dependsOn with no way to resolve the reference", () => {
    // Without a resolver apply hands the provider the provisional string, and the strand cascade
    // reads every reference as dead. Both are silent, so the declaration is refused instead.
    const definitions = {
      execute: {
        ...policy,
        delivery: "continue-with-simulation" as const,
        describe: () => presentation,
        dependsOn: (payload: Sql) => [payload.sql],
        apply: async () => {},
      },
    };

    expect(() => defineActions<Host, { execute: Sql }>(definitions, { fence: "none" }))
      .toThrow(/declares dependsOn, so the set needs isResolvedReference/);
    expect(() => defineActions<Host, { execute: Sql }>(
      definitions, { fence: "none", isResolvedReference: () => true })).not.toThrow();
  });

  it("refuses a tag whose siblings disagree about the label shown for it", () => {
    expect(() => defineActions<Host, { execute: Sql; publish: { page: string } }>({
      execute: {
        kind: { tag: "sql", label: "Run SQL" },
        autoApprovable: false,
        delivery: "continue-with-simulation",
        describe: () => presentation,
        apply: async () => {},
      },
      publish: {
        kind: { tag: "sql", label: "Publish" },
        autoApprovable: false,
        delivery: "continue-with-simulation",
        describe: () => presentation,
        apply: async () => {},
      },
    }, { fence: "none" })).toThrow(/tag "sql" is declared with two labels, "Run SQL" and "Publish"/);
  });

  it("auto-approves only the kinds that declared it, not their tag siblings", async () => {
    const { actions } = bind();
    const submitAction = submitSpy();
    const queue = fakeQueue(submitAction);

    // `publish` shares `execute`'s tag and label but declares `autoApprovable: false`, so an opt-in
    // the user granted the tag must not carry it.
    await actions.submit(queue, "execute", { sql: "one" });
    await actions.submit(queue, "publish", { page: "p" });

    expect(submitAction.mock.calls.map(([, sent]) => sent.autoApprovable)).toEqual([true, false]);
  });

  it("throws on an unknown id, and retains a record whose apply failed", async () => {
    const { actions, journal, outcomes } = bind({
      apply: async () => { throw new Error("syntax error"); },
    });
    await expect(actions.apply(99)).rejects.toThrow("Unknown pending action: 99");

    const id = journal.allocate({ kind: "execute", payload: { sql: "bad" } });
    await expect(actions.apply(id)).rejects.toThrow("syntax error");
    expect(journal.get(id)).toBeDefined();
    expect(outcomes).toEqual(["failed"]);
  });

  it("removes the record on apply by default", async () => {
    const { actions, journal } = bind();
    const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });

    await actions.apply(id);
    expect(journal.get(id)).toBeUndefined();
  });

  it("retains the applied record carrying the artifacts the handler returned", async () => {
    const { actions, journal } = bind({
      retainApplied: true,
      apply: async payload => ({ action: { ...payload, rows: 7 } }),
    });
    const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });

    await actions.apply(id);

    expect(journal.get(id)).toEqual({
      state: "applied",
      action: { kind: "execute", payload: { sql: "one", rows: 7 } },
    });
    expect(journal.listPending()).toEqual([]);
  });

  it("asks a retention predicate by the text of a kind, which is what a number's key becomes", () => {
    const asked: string[] = [];
    defineActions<object, { 7: string }>({ 7: {
      kind: { tag: "seven", label: "Seven" }, autoApprovable: false, delivery: "await-decision",
      describe: () => presentation, apply: async () => {},
    } }, { fence: "none", retainApplied: kind => { asked.push(kind satisfies "7"); return kind === "7"; } });
    expect(asked).toEqual(["7"]);
  });

  it("dispatches by kind rather than assuming the first definition", async () => {
    const { actions, journal, host } = bind();
    const id = journal.allocate({ kind: "publish", payload: { page: "home" } });

    await actions.apply(id);
    expect(host.ran).toEqual(["home"]);
  });

  it("settles a replayed apply of a retained record, but still refuses to reject it", async () => {
    const applied: string[] = [];
    const { actions, journal, host, outcomes } = bind({
      retainApplied: true,
      apply: async payload => void applied.push(payload.sql),
    });
    const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });
    await actions.apply(id);

    // The overseer retries apply after crashing before its own state write. Nothing changed, so
    // the retry reports success without touching the provider or firing the invalidation hook.
    await expect(actions.apply(id)).resolves.toBeUndefined();
    expect(applied).toEqual(["one"]);
    expect(outcomes).toEqual(["applied"]);

    // The retained record is what a revert hook reads back, so a stray reject must not delete it.
    await expect(actions.reject(id)).rejects.toThrow(`Action ${id} is no longer pending.`);
    expect(host.ran).toEqual([]);
    expect(journal.get(id)).toBeDefined();
  });

  it("rejects a pending action once, and no-ops on an unknown id", async () => {
    const { actions, journal, host, outcomes } = bind();
    const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });

    expect(await actions.reject(id)).toBeUndefined();
    expect(host.ran).toEqual(["rejected one"]);
    expect(journal.get(id)).toBeUndefined();

    expect(await actions.reject(id)).toBeUndefined();
    expect(outcomes).toEqual(["rejected"]);
  });

  it("reports an outcome the facet resolved itself", async () => {
    const { actions, outcomes } = bind();
    await actions.resolved("reverted");
    expect(outcomes).toEqual(["reverted"]);
  });

  it("withdraws the action even when its reject hook throws", async () => {
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { actions, journal, outcomes } = bind({
        reject: async () => { throw new Error("cleanup failed"); },
      });
      const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });

      await expect(actions.reject(id)).resolves.toBeUndefined();
      expect(outcomes).toEqual(["rejected"]);
      expect(journal.get(id)).toBeUndefined();
      expect(JSON.stringify(logged.mock.calls)).toMatch(/reject\.hook\.failed(?!.*cleanup failed)/);
    } finally {
      logged.mockRestore();
    }
  });

  it("publishes the retention flag the facet's assert reads", () => {
    expect(bind().actions.retainsApplied).toBe(false);
    expect(bind({ retainApplied: true }).actions.retainsApplied).toBe(true);
  });

  it("never lets a failing invalidation hook mask or manufacture a result", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failing = { afterResolve: async () => { throw new Error("cache unreachable"); } };

      // A completed action stays completed: the hook cannot report success as failure.
      const applied = bind(failing);
      const first = applied.journal.allocate({ kind: "execute", payload: { sql: "one" } });
      await expect(applied.actions.apply(first)).resolves.toBeUndefined();
      expect(applied.host.ran).toEqual(["one"]);
      expect(applied.journal.get(first)).toBeUndefined();

      // A failed apply still reports the provider's own error, not the hook's.
      const failed = bind({ ...failing, apply: async () => { throw new Error("syntax error"); } });
      const second = failed.journal.allocate({ kind: "execute", payload: { sql: "bad" } });
      await expect(failed.actions.apply(second)).rejects.toThrow("syntax error");
      expect(failed.journal.get(second)).toBeDefined();

      // Dropped, but never silently: each failure is reported for someone to act on.
      expect(logged.mock.calls.map(([entry]) => (entry as { outcome: string }).outcome))
        .toEqual(["applied", "failed"]);
      expect(JSON.stringify(logged.mock.calls)).not.toContain("cache unreachable");
    } finally {
      logged.mockRestore();
    }
  });

  it("lists auto-approvable kinds only, deduped by tag", () => {
    const { actions } = bind();
    expect(actions.autoApprovableKinds()).toEqual([{ tag: "sql", label: "Run SQL" }]);
  });

  it("leaves out a tag none of whose definitions is auto-approvable", () => {
    const set = defineActions<Host, { execute: Sql }>({
      execute: {
        ...policy,
        delivery: "continue-with-simulation",
        describe: () => presentation,
        apply: async () => {},
      },
    }, { fence: "none" });
    expect(set.bind(new ActionJournal(makeKv(), { namespace: "pending" }), { ran: [] })
      .autoApprovableKinds()).toEqual([]);
  });

  it("serializes concurrent resolutions of one id into a single provider effect", async () => {
    // The overseer validates that a record is still pending and then awaits before dispatching,
    // with the DO input gate open across that await, so two approvals of one id can both arrive.
    // Unserialized, both pass the journal check and both call the provider.
    const inFlight = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let started = 0;
    const { actions, host, journal } = bind({
      apply: async (payload, target) => {
        started += 1;
        entered.resolve();
        await inFlight.promise;
        target.ran.push(payload.sql);
      },
    });
    const id = journal.allocate({ kind: "execute", payload: { sql: "once" } });
    journal.markSubmitted(id);

    const first = actions.apply(id);
    const second = actions.apply(id);

    // Await the provider call itself rather than a delay: while the first is parked on `inFlight`,
    // the second cannot have started, because the gate only opens in the first's `finally`.
    await entered.promise;
    expect(started).toBe(1);

    inFlight.resolve();
    await first;
    // The first applied it; the second resolves as an idempotent retry, with no second effect.
    await expect(second).resolves.toBeUndefined();
    expect(host.ran).toEqual(["once"]);
    expect(started).toBe(1);
  });

  it("refuses a rejection racing the apply that already ran", async () => {
    // Same window, with the overseer's other callback: reporting success here would leave its
    // record "rejected" for an action the provider ran.
    const inFlight = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const { actions, host, journal } = bind({
      apply: async (payload, target) => {
        entered.resolve();
        await inFlight.promise;
        target.ran.push(payload.sql);
      },
    });
    const id = journal.allocate({ kind: "execute", payload: { sql: "once" } });
    journal.markSubmitted(id);

    const applied = actions.apply(id);
    const rejected = actions.reject(id);

    await entered.promise;
    inFlight.resolve();
    await applied;

    await expect(rejected).rejects.toThrow(`Action ${id} is no longer pending.`);
    // The reject handler never ran, so nothing contradicts the applied effect.
    expect(host.ran).toEqual(["once"]);
  });

  it("still no-ops a rejection replayed after the record is gone", async () => {
    // The overseer can crash before its own state write, and a later activation's retry has to be
    // able to settle the action: only ids the applied memory names are refused, and a rejected
    // removal leaves none.
    const { actions, journal, host, outcomes } = bind();
    const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });
    journal.markSubmitted(id);

    await actions.reject(id);
    await expect(actions.reject(id)).resolves.toBeUndefined();

    expect(host.ran).toEqual(["rejected one"]);
    expect(outcomes).toEqual(["rejected"]);
  });

  it("settles a replayed resolution from a later activation after the applied record is gone", async () => {
    // The overseer offers retry-or-discard when the reply to a successful apply is lost. Durable
    // memory answers both: the retry resolves with no second provider call, and the discard is
    // refused rather than recorded as "rejected" for an action the provider ran.
    const dead = bind();
    const id = dead.journal.allocate({ kind: "execute", payload: { sql: "one" } });
    dead.journal.markSubmitted(id);
    await dead.actions.apply(id);
    expect(dead.journal.get(id)).toBeUndefined();

    const revived = bind({ journal: dead.journal });
    await expect(revived.actions.apply(id)).resolves.toBeUndefined();
    await expect(revived.actions.reject(id)).rejects.toThrow(`Action ${id} is no longer pending.`);
    expect(revived.host.ran).toEqual([]);
    expect(revived.outcomes).toEqual([]);
  });

  it("shares one queue with the facet's revert seam", async () => {
    // Revert lives outside this module, so a second queue beside `queue` would serialize
    // apply-vs-apply and revert-vs-revert while leaving apply-vs-revert interleaved.
    const applying = Promise.withResolvers<void>();
    const order: string[] = [];
    const { actions, journal } = bind({
      apply: async () => {
        order.push("apply:start");
        await applying.promise;
        order.push("apply:end");
      },
    });
    const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });
    journal.markSubmitted(id);

    const applied = actions.apply(id);
    const reverted = actions.runExclusive(() => void order.push("revert"));

    applying.resolve();
    await Promise.all([applied, reverted]);
    expect(order).toEqual(["apply:start", "apply:end", "revert"]);
  });

  describe("with a recover hook", () => {
    type Recover = NonNullable<ActionDefinition<Sql, Host>["recover"]>;
    const withRecover = (
      recover: Recover,
      options: { claims?: boolean; retains?: boolean; format?: string } = {},
    ) => {
      const host: Host = { ran: [] };
      const outcomes: ResolveOutcome[] = [];
      const journal = new ActionJournal<TaggedAction<{ execute: Sql }>>(makeKv(), { namespace: "pending" });
      const actions = defineActions<Host, { execute: Sql }>({ execute: {
        kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision",
        claimBeforeApply: options.claims ?? true, describe: () => presentation, recover,
          ...(options.format !== undefined && { recoveryFormat: options.format }),
        apply: async (payload, target) => void target.ran.push(payload.sql),
      } }, {
        fence: "authority", retainApplied: options.retains ?? false,
        afterResolve: (_host, outcome) => void outcomes.push(outcome),
      }).bind(journal, host);
      const orphan = (recoverable: boolean | string = true): number => {
        const id = journal.allocate({ kind: "execute", payload: { sql: "one" } }, { generation: "g1" });
        journal.markClaimed(id, recoverable ? { recoverable } : undefined);
        return id;
      };
      return { host, journal, outcomes, actions, orphan };
    };

    it.each<[string, string | undefined, string | boolean, boolean]>([
      ["the format it was written in", "v1", "v1", true],
      ["another format", "v2", "v1", false],
      ["a format it does not name", undefined, "v1", false],
      ["a format, of a claim that names none", "v2", true, false],
    ])("asks about a claim only in %s", async (_, format, claimed, asked) => {
      const recover = vi.fn<Recover>(async () => ({ outcome: "not-applied" }));
      const { host, actions, orphan } = withRecover(recover, { format });
      const applying = actions.apply(orphan(claimed), { generation: "g1" });
      await expect(applying).rejects.toThrow(asked ? "did not take effect" : APPLY_OUTCOME_UNKNOWN_MESSAGE);
      if (asked) await actions.apply(1, { generation: "g1" });
      expect([recover.mock.calls.length, host.ran.length]).toEqual(asked ? [1, 1] : [0, 0]);
    });

    it("sends nothing under a sign-in that changed while it was asked about", async () => {
      // The caller read "g1" before the probe; only a new call can see that it is now "g2".
      const { host, journal, actions, orphan } = withRecover(async () => ({ outcome: "not-applied" }));
      const id = orphan(true);
      const { failed } = await actions.applyList({ branch: null }, [id], { generation: "g1" });
      expect([host.ran, failed?.retryable, journal.get(id)?.state]).toEqual([[], true, "pending"]);
      await expect(actions.apply(id, { generation: "g2" })).rejects.toThrow("has since been replaced");
      expect(host.ran).toEqual([]);
    });

    it("names the format in the claim it writes", async () => {
      const { journal, actions } = withRecover(async () => ({ outcome: "unknown" }), { format: "v1" });
      const claims = vi.spyOn(journal, "markClaimed");
      const id = journal.allocate({ kind: "execute", payload: { sql: "one" } }, { generation: "g1" });
      await actions.apply(id, { generation: "g1" });
      expect(claims).toHaveBeenCalledWith(id, { recoverable: "v1" });
    });

    it("keeps what it found for a revert, and does not run the handler", async () => {
      const { host, journal, outcomes, actions, orphan } =
        withRecover(async () => ({ outcome: "applied", action: { sql: "found" } }), { retains: true });
      const id = orphan();
      await actions.apply(id, { generation: "g1" });
      await actions.apply(id, { generation: "g1" });
      expect(journal.get(id)).toMatchObject({ state: "applied", action: { payload: { sql: "found" } } });
      expect([host.ran, outcomes]).toEqual([[], ["applied"]]);
    });

    it("takes only a clear no for leave to send again", async () => {
      const { host, journal, actions, orphan } = withRecover(async () => ({ outcome: "NOT_FOUND" }) as never);
      const id = await orphan();
      await expect(actions.apply(id, { generation: "g1" })).rejects.toThrow();
      expect(host.ran).toEqual([]);
      expect(journal.get(id)).toMatchObject({ state: "failed", outcome: "unknown" });
    });

    it("keeps the claim when the check fails, so the next apply checks again", async () => {
      const { host, journal, actions, orphan } = withRecover(async () => { throw new Error("down"); });
      const id = orphan();
      for (let call = 0; call < 2; call++) {
        await expect(actions.apply(id, { generation: "g1" })).rejects.toThrow("could not be checked");
        expect(journal.get(id)?.state).toBe("claimed");
      }
      await actions.reject(id);
      expect([host.ran, journal.get(id)]).toEqual([[], undefined]);
    });

    it("logs which check failed and how, without the words a provider can have written", async () => {
      const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const { actions, orphan } = withRecover(async () => {
          throw Object.assign(new TypeError("ERR token=live\n    at live (secret.ts:1:1)"), { status: 503 });
        });
        const id = await orphan();
        await expect(actions.apply(id, { generation: "g1" })).rejects.toThrow("could not be checked");
        const text = JSON.stringify(logged.mock.calls);
        expect(text).not.toMatch(/live|secret/);
        expect(logged.mock.calls[0]![0]).toMatchObject({
          event: "actions.recover.failed", action: id, error: expect.stringMatching(/^TypeError 503 at .*actions\.test\.ts/),
        });
      } finally {
        logged.mockRestore();
      }
    });

    it("is left out of what a session replays until it is known, since it may have landed", async () => {
      const { actions, orphan } = withRecover(async () => { throw new Error("down"); });
      const session = await actions.session({ submitAction: submitSpy(), holdsAction: async () => true } as never);
      const id = orphan();
      const waiting = await session.submit("execute", { sql: "next" }, { fence: { generation: "g1" } });
      await expect(actions.apply(id, { generation: "g1" })).rejects.toThrow("could not be checked");
      expect(session.pending().map(entry => entry.id)).toEqual([waiting]);
    });

    it("is not asked under another authority, whose view proves nothing", async () => {
      const recover = vi.fn<Recover>(async () => ({ outcome: "not-applied" }));
      const { host, actions, orphan } = withRecover(recover);
      await expect(actions.apply(orphan(), { generation: "g2" })).rejects.toThrow(APPLY_OUTCOME_UNKNOWN_MESSAGE);
      expect([recover.mock.calls.length, host.ran]).toEqual([0, []]);
    });

    it("needs the claim that tells an interrupted action from a waiting one", () => {
      expect(() => withRecover(async () => ({ outcome: "unknown" }), { claims: false })).toThrow("claimBeforeApply");
    });

    it("does not run single-action recover on interrupted batch claims or claims without recoverable provenance", async () => {
      const entered = Promise.withResolvers<void>();
      const recover = vi.fn<Recover>(async () => ({ outcome: "not-applied" }));
      const apply = vi.fn(async (payload: Sql, target: Host) => { target.ran.push(payload.sql); });
      const kv = makeKv();
      const deadJournal = new ActionJournal<TaggedAction<{ execute: Sql }>>(kv, { namespace: "pending" });
      const makeSet = () => defineActions<Host, { execute: Sql }>({ execute: {
        kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision",
        claimBeforeApply: true, describe: () => presentation, recover, apply,
      } }, {
        fence: "authority",
        batch: {
          kinds: ["execute"],
          apply: async () => {
            entered.resolve();
            await Promise.withResolvers<void>().promise;
          },
        },
      });
      const dead = makeSet().bind(deadJournal, { ran: [] });
      const batchA = deadJournal.allocate({ kind: "execute", payload: { sql: "batched-a" } }, { generation: "g1" });
      const batchB = deadJournal.allocate({ kind: "execute", payload: { sql: "batched-b" } }, { generation: "g1" });
      deadJournal.markSubmitted(batchA);
      deadJournal.markSubmitted(batchB);
      void dead.applyList({ branch: null }, [batchA, batchB], { generation: "g1" });
      await entered.promise;

      const legacyId = deadJournal.allocate({ kind: "execute", payload: { sql: "legacy" } }, { generation: "g1" });
      deadJournal.markClaimed(legacyId);

      const revivedJournal = new ActionJournal<TaggedAction<{ execute: Sql }>>(kv, { namespace: "pending" });
      const host: Host = { ran: [] };
      const revived = makeSet().bind(revivedJournal, host);

      const batchResultA = await revived.applyList({ branch: null }, [batchA], { generation: "g1" });
      expect(batchResultA.failed).toMatchObject({
        action: batchA, retryable: false, outcomeUnknown: true,
      });
      const batchResultB = await revived.applyList({ branch: null }, [batchB], { generation: "g1" });
      expect(batchResultB.failed).toMatchObject({
        action: batchB, retryable: false, outcomeUnknown: true,
      });
      const legacyResult = await revived.applyList({ branch: null }, [legacyId], { generation: "g1" });
      expect(legacyResult.failed).toMatchObject({
        action: legacyId, retryable: false, outcomeUnknown: true,
      });
      expect([recover.mock.calls.length, apply.mock.calls.length, host.ran]).toEqual([0, 0, []]);
    });

    it("resolves retainApplied predicate once in defineActions before any dispatch", async () => {
      expect(() => defineActions<Host, { execute: Sql }>({ execute: {
        kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision",
        describe: () => presentation,
        apply: async () => {},
      } }, {
        fence: "none",
        retainApplied: () => { throw new Error("bad predicate"); },
      })).toThrow("bad predicate");

      const retainPredicate = vi.fn((kind: "execute" | "other") => kind === "execute");
      const set = defineActions<Host, { execute: Sql; other: Sql }>({
        execute: {
          kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision",
          describe: () => presentation, apply: async () => {},
        },
        other: {
          kind: { tag: "other", label: "Other" }, autoApprovable: true, delivery: "await-decision",
          describe: () => presentation, apply: async () => {},
        },
      }, { fence: "none", retainApplied: retainPredicate });
      expect(retainPredicate).toHaveBeenCalledTimes(2);

      const journal = new ActionJournal<TaggedAction<{ execute: Sql; other: Sql }>>(
        makeKv(),
        { namespace: "pending" },
      );
      const actions = set.bind(journal, { ran: [] });
      const keepId = journal.allocate({ kind: "execute", payload: { sql: "keep" } });
      const dropId = journal.allocate({ kind: "other", payload: { sql: "drop" } });
      await actions.apply(keepId);
      await actions.apply(dropId);
      expect(retainPredicate).toHaveBeenCalledTimes(2);
      expect(journal.get(keepId)?.state).toBe("applied");
      expect(journal.get(dropId)).toBeUndefined();
    });

    it("passes ctx.fence to recover so a hook can reject probes after a mid-apply reconnect", async () => {
      let currentAuthority = "g1";
      const journal = new ActionJournal<TaggedAction<{ execute: Sql }>>(makeKv(), { namespace: "pending" });
      const actions = defineActions<Host, { execute: Sql }>({ execute: {
        kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision",
        claimBeforeApply: true, describe: () => presentation,
        apply: async () => {
          currentAuthority = "g2";
          throw new ActionOutcomeUnknownError("timed out");
        },
        recover: async (_payload, _host, ctx) => (
          ctx.fence?.generation === currentAuthority
            ? { outcome: "not-applied" }
            : { outcome: "unknown" }
        ),
      } }, { fence: "authority" }).bind(journal, { ran: [] });

      const id = journal.allocate({ kind: "execute", payload: { sql: "one" } }, { generation: "g1" });
      journal.markSubmitted(id);
      const result = await actions.applyList({ branch: null }, [id], { generation: "g1" });
      expect(result.failed).toMatchObject({ action: id, retryable: false, outcomeUnknown: true });
      expect(journal.get(id)).toMatchObject({ state: "failed", outcome: "unknown" });
    });

    it("never asks a recover hook a later deploy adds about a claim made without one", async () => {
      const kv = makeKv();
      const bindTo = (extra: Partial<ActionDefinition<Sql, Host>>) => {
        const journal = new ActionJournal<TaggedAction<{ execute: Sql }>>(kv, { namespace: "pending" });
        return { journal, actions: defineActions<Host, { execute: Sql }>({ execute: {
          kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision",
          claimBeforeApply: true, describe: () => presentation, apply: async () => {}, ...extra,
        } }, { fence: "none" }).bind(journal, { ran: [] }) };
      };
      const entered = Promise.withResolvers<void>();
      const old = bindTo({ apply: async () => { entered.resolve(); await Promise.withResolvers<void>().promise; } });
      const id = old.journal.allocate({ kind: "execute", payload: { sql: "one" } });
      old.journal.markSubmitted(id);
      void old.actions.apply(id);
      await entered.promise;

      const recover = vi.fn<Recover>(async () => ({ outcome: "not-applied" }));
      const apply = vi.fn(async () => {});
      const upgraded = bindTo({ recover, apply });
      await expect(upgraded.actions.apply(id)).rejects.toThrow(APPLY_OUTCOME_UNKNOWN_MESSAGE);
      expect([recover.mock.calls.length, apply.mock.calls.length]).toEqual([0, 0]);
    });

    it("asks recover about the stored payload, whatever apply did to its own", async () => {
      const asked: string[] = [];
      const journal = new ActionJournal<TaggedAction<{ execute: Sql }>>(makeKv(), { namespace: "pending" });
      const actions = defineActions<Host, { execute: Sql }>({ execute: {
        kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision",
        claimBeforeApply: true, describe: () => presentation,
        apply: async payload => { payload.sql = "consumed"; throw new ActionOutcomeUnknownError("lost"); },
        recover: async payload => { asked.push(payload.sql); return { outcome: "applied" }; },
      } }, { fence: "none" }).bind(journal, { ran: [] });
      const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });
      journal.markSubmitted(id);
      await actions.apply(id);
      expect(asked).toEqual(["one"]);
    });

    it.each([false, true])("marks every action of a batch that landed, when clearing one record fails (claims: %s)", async claims => {
      const kv = makeKv();
      const journal = new ActionJournal<TaggedAction<{ execute: Sql }>>(kv, { namespace: "pending" });
      const run = vi.fn(async () => {});
      const actions = defineActions<Host, { execute: Sql }>({ execute: {
        kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision",
        claimBeforeApply: claims, describe: () => presentation, apply: run,
      } }, { fence: "none", batch: { kinds: ["execute"], apply: run } }).bind(journal, { ran: [] });
      const ids = ["one", "two"].map(sql => journal.allocate({ kind: "execute", payload: { sql } }));
      for (const id of ids) journal.markSubmitted(id);
      const cleanup = vi.spyOn(kv, "delete").mockImplementationOnce(() => { throw new Error("storage unavailable"); });
      expect(await actions.applyList({ branch: null }, ids)).toEqual({ applied: ids });
      cleanup.mockRestore();
      expect(await actions.applyList({ branch: null }, ids)).toEqual({ applied: ids });
      expect(run).toHaveBeenCalledTimes(1);
    });

    it("sends the approved payload after a recover hook changed its own", async () => {
      const kv = makeKv();
      const journal = new ActionJournal<TaggedAction<{ execute: Sql }>>(kv, { namespace: "pending" });
      const entered = Promise.withResolvers<void>();
      const sent: string[] = [];
      const bindTo = (apply: (payload: Sql) => Promise<void>) => defineActions<Host, { execute: Sql }>({ execute: {
        kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision",
        claimBeforeApply: true, describe: () => presentation, apply,
        recover: async payload => { payload.sql = "consumed"; return { outcome: "not-applied" }; },
      } }, { fence: "none" }).bind(journal, { ran: [] });
      const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });
      journal.markSubmitted(id);
      void bindTo(async () => { entered.resolve(); await new Promise(() => {}); }).apply(id);
      await entered.promise;
      await bindTo(async ({ sql }) => { sent.push(sql); }).apply(id);
      expect(sent).toEqual(["one"]);
    });

    it("keeps an applied action applied when its record outlives the memory of it", async () => {
      const kv = makeKv();
      const journal = new ActionJournal<Sql>(kv, { namespace: "pending", maxPending: 1 });
      const retire = (sql: string): number => {
        const id = journal.allocate({ sql });
        journal.markSubmitted(id);
        try { journal.retire(id); } catch { /* its record stays */ }
        return id;
      };
      const remove = kv.delete.bind(kv);
      let stuck = true;
      vi.spyOn(kv, "delete").mockImplementation(key => {
        if (stuck && key.includes("1")) throw new Error("storage unavailable");
        return remove(key);
      });
      expect(retire("one")).toBe(1);
      for (const sql of ["two", "three", "four"]) retire(sql);
      expect(journal.listPendingAcrossBranches()).toEqual([]);
      expect(journal.wasApplied(1)).toBe(true);
      stuck = false;
      retire("five");
      expect(journal.get(1)).toBeUndefined();
      expect(journal.wasApplied(1)).toBe(false);
    });

    it("records an unknown outcome without a hook though the record cannot be read again", async () => {
      const journal = new ActionJournal<TaggedAction<{ execute: Sql }>>(makeKv(), { namespace: "pending" });
      const run = vi.fn(async () => {
        vi.spyOn(journal, "get").mockImplementationOnce(() => { throw new Error("storage unavailable"); });
        throw new ActionOutcomeUnknownError("lost");
      });
      const actions = defineActions<Host, { execute: Sql }>({ execute: {
        kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision", describe: () => presentation, apply: run,
      } }, { fence: "none" }).bind(journal, { ran: [] });
      const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });
      journal.markSubmitted(id);
      await actions.apply(id).catch(() => {});
      vi.restoreAllMocks();
      await actions.apply(id).catch(() => {});
      expect(run).toHaveBeenCalledTimes(1);
      expect(journal.get(id)).toMatchObject({ state: "failed", outcome: "unknown" });
    });

    it("marks a batch that landed though its records cannot be read again", async () => {
      const kv = makeKv();
      const journal = new ActionJournal<TaggedAction<{ execute: Sql }>>(kv, { namespace: "pending" });
      const run = vi.fn(async () => {
        vi.spyOn(journal, "get").mockImplementationOnce(() => { throw new Error("storage unavailable"); });
      });
      const actions = defineActions<Host, { execute: Sql }>({ execute: {
        kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision", describe: () => presentation, apply: async () => {},
      } }, { fence: "none", batch: { kinds: ["execute"], apply: run } }).bind(journal, { ran: [] });
      const ids = ["one", "two"].map(sql => journal.allocate({ kind: "execute", payload: { sql } }));
      for (const id of ids) journal.markSubmitted(id);
      await actions.applyList({ branch: null }, ids).catch(() => {});
      vi.restoreAllMocks();
      expect(ids.map(id => journal.wasApplied(id))).toEqual([true, true]);
    });

    it("sends the rest of an unclaimed batch again behind one that could not be recorded", async () => {
      const kv = makeKv();
      const journal = new ActionJournal<TaggedAction<{ execute: Sql }>>(kv, { namespace: "pending" });
      const sent: string[] = [];
      const actions = defineActions<Host, { execute: Sql }>({ execute: {
        kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision",
        describe: () => presentation, apply: async payload => { sent.push(payload.sql); },
      } }, { fence: "none", batch: { kinds: ["execute"], apply: async run => {
        sent.push(...run.map(({ action }) => action.payload.sql));
        if (sent.length === 2) vi.spyOn(kv, "put").mockImplementationOnce(() => { throw new Error("storage unavailable"); });
      } } }).bind(journal, { ran: [] });
      const ids = ["first", "last"].map(sql => journal.allocate({ kind: "execute", payload: { sql } }));
      for (const id of ids) journal.markSubmitted(id);
      await expect(actions.applyList({ branch: null }, ids)).rejects.toThrow("storage unavailable");
      await actions.applyList({ branch: null }, ids);
      expect(sent).toEqual(["first", "last", "first", "last"]);
    });

    it("does not show a change while asking whether it landed", async () => {
      const journal = new ActionJournal<TaggedAction<{ execute: Sql }>>(makeKv(), { namespace: "pending" });
      const shown: number[][] = [];
      const actions = defineActions<Host, { execute: Sql }>({ execute: {
        kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision",
        claimBeforeApply: true, describe: () => presentation,
        apply: async () => { shown.push(seen()); throw new ActionOutcomeUnknownError("lost"); },
        recover: async () => { shown.push(seen()); return { outcome: "applied" }; },
      } }, { fence: "none" }).bind(journal, { ran: [] });
      const session = await actions.session({ submitAction: submitSpy(), holdsAction: async () => true } as never);
      const seen = () => session.pending().map(({ id }) => id);
      const id = await session.submit("execute", { sql: "one" });
      await actions.apply(id);
      expect(shown).toEqual([[id], []]);
    });

    it("marks the rest of a batch that landed, when one of it cannot be marked", async () => {
      const kv = makeKv();
      const journal = new ActionJournal<TaggedAction<{ execute: Sql }>>(kv, { namespace: "pending" });
      const actions = defineActions<Host, { execute: Sql }>({ execute: {
        kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision",
        claimBeforeApply: true, describe: () => presentation, apply: async () => {},
      } }, { fence: "none", batch: { kinds: ["execute"], apply: async () => {
        vi.spyOn(kv, "put").mockImplementationOnce(() => { throw new Error("storage unavailable"); });
      } } }).bind(journal, { ran: [] });
      const ids = ["one", "two"].map(sql => journal.allocate({ kind: "execute", payload: { sql } }));
      for (const id of ids) journal.markSubmitted(id);
      await expect(actions.applyList({ branch: null }, ids)).rejects.toThrow("storage unavailable");
      expect(ids.map(id => journal.wasApplied(id))).toEqual([false, true]);
    });

    it.each([false, true])("reports an action applied when only its cleanup fails (retained: %s)", async retains => {
      const kv = makeKv();
      const journal = new ActionJournal<TaggedAction<{ execute: Sql }>>(kv, { namespace: "pending" });
      const host: Host = { ran: [] };
      const actions = defineActions<Host, { execute: Sql }>({ execute: {
        kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision",
        claimBeforeApply: true, describe: () => presentation, apply: async (payload, target) => void target.ran.push(payload.sql),
      } }, { fence: "none", retainApplied: retains }).bind(journal, host);
      const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });
      journal.markSubmitted(id);
      const cleanup = vi.spyOn(kv, "delete").mockImplementation(() => { throw new Error("storage unavailable"); });
      expect(await actions.applyList({ branch: null }, [id])).toEqual({ applied: [id] });
      cleanup.mockRestore();
      expect(await actions.applyList({ branch: null }, [id])).toEqual({ applied: [id] });
      expect(host.ran).toEqual(["one"]);
    });

    it("marks a failed recovery probe retryable with outcomeUnknown and retries recover without re-running apply", async () => {
      let probeCalls = 0;
      const apply = vi.fn(async (payload: Sql, target: Host) => { target.ran.push(payload.sql); });
      const host: Host = { ran: [] };
      const journal = new ActionJournal<TaggedAction<{ execute: Sql }>>(makeKv(), { namespace: "pending" });
      const actions = defineActions<Host, { execute: Sql }>({ execute: {
        kind: { tag: "sql", label: "Run SQL" }, autoApprovable: true, delivery: "await-decision",
        claimBeforeApply: true, describe: () => presentation, apply,
        recover: async () => {
          if (++probeCalls === 1) throw new Error("provider temporarily unavailable");
          return { outcome: "applied" };
        },
      } }, { fence: "authority" }).bind(journal, host);

      const id = journal.allocate({ kind: "execute", payload: { sql: "one" } }, { generation: "g1" });
      journal.markClaimed(id, { recoverable: true });

      const first = await actions.applyList({ branch: null }, [id], { generation: "g1" });
      expect(first.failed).toMatchObject({ action: id, retryable: true, outcomeUnknown: true });
      expect(journal.get(id)?.state).toBe("claimed");

      const second = await actions.applyList({ branch: null }, [id], { generation: "g1" });
      expect(second).toEqual({ applied: [id] });
      expect([probeCalls, apply.mock.calls.length, host.ran]).toEqual([2, 0, []]);
    });
  });

  it("rolls a claim back when the handler leaves the action retryable", async () => {
    let attempts = 0;
    const { actions, journal, host, outcomes } = bind({
      claimBeforeApply: true,
      apply: async (payload, target) => {
        if (++attempts === 1) throw new Error("provider unreachable");
        target.ran.push(payload.sql);
      },
    });
    const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });
    journal.markSubmitted(id);

    await expect(actions.apply(id)).rejects.toThrow("provider unreachable");
    // Back to pending rather than left claimed, or the retry below would read as an orphan.
    expect(journal.get(id)).toEqual({
      state: "pending",
      action: { kind: "execute", payload: { sql: "one" } },
    });

    await actions.apply(id);
    expect(host.ran).toEqual(["one"]);
    expect(outcomes).toEqual(["failed", "applied"]);
  });

  it("stores a terminal failure that no later attempt re-runs", async () => {
    let attempts = 0;
    const { actions, journal, outcomes } = bind({
      claimBeforeApply: true,
      apply: async () => {
        attempts += 1;
        throw new ActionApplyError("The provider already captured this payment.");
      },
    });
    const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });
    journal.markSubmitted(id);

    await expect(actions.apply(id)).rejects.toThrow("already captured this payment");
    expect(journal.get(id)?.state).toBe("failed");
    // It must stop projecting: a read simulating this action would describe an effect that failed.
    expect(journal.listPending()).toEqual([]);

    // The stored message is the answer every replay gets, with no second provider call.
    await expect(actions.apply(id)).rejects.toThrow("The provider already captured this payment.");
    expect(attempts).toBe(1);

    // Only the user clearing it removes the record.
    await expect(actions.reject(id)).resolves.toBeUndefined();
    expect(journal.get(id)).toBeUndefined();
    expect(outcomes).toEqual(["failed", "rejected"]);
  });

  it("reports an unknown outcome for a claim whose activation died mid-dispatch, and lets reject clear it", async () => {
    const entered = Promise.withResolvers<void>();
    // The first bind parks inside the provider call and never returns -- the activation is gone.
    const dead = bind({
      claimBeforeApply: true,
      apply: async () => {
        entered.resolve();
        await Promise.withResolvers<void>().promise;
      },
    });
    const applyId = dead.journal.allocate({ kind: "execute", payload: { sql: "apply" } });
    const rejectId = dead.journal.allocate({ kind: "execute", payload: { sql: "reject" } });
    void dead.actions.apply(applyId);
    await entered.promise;
    dead.journal.markClaimed(rejectId);

    const revived = bind({ journal: dead.journal, claimBeforeApply: true });

    // Neither verb may run a handler over it: the call went out and nothing here can say whether
    // the provider ran it. Apply tells the user exactly that; reject withdraws it on the first try.
    await expect(revived.actions.apply(applyId)).rejects.toThrow(APPLY_OUTCOME_UNKNOWN_MESSAGE);
    await expect(revived.actions.reject(rejectId)).resolves.toBeUndefined();
    expect(revived.host.ran).toEqual([]);
    expect(revived.journal.get(applyId)?.error).toBe(APPLY_OUTCOME_UNKNOWN_MESSAGE);
    expect(revived.journal.get(rejectId)).toBeUndefined();
    expect(revived.outcomes).toEqual(["failed", "rejected"]);
  });

  it("never rolls a claim back once the provider effect has landed", async () => {
    // The post-apply journal write is the one failure that must not read as retryable: the
    // provider already ran, so restoring `pending` would offer the user a second irreversible
    // apply. No invalidation hook fires either — the write that would have justified one failed.
    const kv = makeKv();
    const journal = new ActionJournal<TaggedAction<Actions>>({
      ...kv,
      delete: key => { throw new Error(`storage unavailable: ${key}`); },
    }, { namespace: "pending" });
    const { actions, host, outcomes } = bind({ journal, claimBeforeApply: true });
    const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });
    journal.markSubmitted(id);

    await expect(actions.apply(id)).rejects.toThrow("storage unavailable");
    expect(host.ran).toEqual(["one"]);
    expect(outcomes).toEqual([]);

    // The retire tombstoned the id before attempting the delete, so the effect is known applied:
    // the stale record stops projecting and stops holding a pending slot.
    expect(journal.wasApplied(id)).toBe(true);
    expect(journal.listPending()).toEqual([]);

    // A retry answers success rather than reporting a landed action as failed: it retries the
    // cleanup, and a delete that fails again is logged, not raised.
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(actions.apply(id)).resolves.toBeUndefined();
      expect(logged).toHaveBeenCalledOnce();
    } finally {
      logged.mockRestore();
    }
    expect(host.ran).toEqual(["one"]);
    expect(outcomes).toEqual([]);

    // And the executed action can never be reported rejected, whatever the record still says.
    await expect(actions.reject(id)).rejects.toThrow(/no longer pending/);
  });

  it("heals an interrupted retire on the next apply, leaving no record behind", async () => {
    const kv = makeKv();
    let failDelete = true;
    const journal = new ActionJournal<TaggedAction<Actions>>({
      ...kv,
      delete: key => {
        if (failDelete) throw new Error(`storage unavailable: ${key}`);
        kv.delete(key);
      },
    }, { namespace: "pending" });
    const { actions, host } = bind({ journal });
    const id = journal.allocate({ kind: "execute", payload: { sql: "one" } });
    journal.markSubmitted(id);

    await expect(actions.apply(id)).rejects.toThrow("storage unavailable");

    failDelete = false;
    await expect(actions.apply(id)).resolves.toBeUndefined();
    expect(host.ran).toEqual(["one"]);
    expect(kv.get(`pending:action:${id}`)).toBeUndefined();
  });

  it("refuses to submit past the pending cap, leaving nothing staged", async () => {
    const { actions, journal } = bind({ maxPending: 2 });
    const submitAction = submitSpy();
    const queue = fakeQueue(submitAction);

    await actions.submit(queue, "execute", { sql: "one" });
    await actions.submit(queue, "execute", { sql: "two" });

    await expect(actions.submit(queue, "execute", { sql: "three" }))
      .rejects.toThrow(/Too many pending actions/);
    expect(submitAction).toHaveBeenCalledTimes(2);
    expect(journal.listPending().map(({ id }) => id)).toEqual([1, 2]);
  });

  it("hands the handlers the journal id, which a provider idempotency key can be derived from", async () => {
    const seen: number[] = [];
    const { actions, journal } = bind({
      apply: async (_payload, _host, ctx) => void seen.push(ctx.id),
      reject: async (_payload, _host, ctx) => void seen.push(ctx.id),
    });
    const applied = journal.allocate({ kind: "execute", payload: { sql: "one" } });
    const rejected = journal.allocate({ kind: "execute", payload: { sql: "two" } });

    await actions.apply(applied);
    await actions.reject(rejected);
    expect(seen).toEqual([applied, rejected]);
  });

  /** A record deploy A staged under a kind deploy B has since renamed or removed. */
  function staleKind(kind = "archive") {
    const journal = new ActionJournal<TaggedAction<Actions>>(makeKv(), { namespace: "pending" });
    const id = journal.allocate({ kind, payload: { sql: "one" } } as never);
    journal.markSubmitted(id);
    return { id, ...bind({ journal }) };
  }

  it("fails a dropped kind terminally instead of throwing a TypeError", async () => {
    const { id, actions, journal, outcomes } = staleKind();

    await expect(actions.apply(id)).rejects.toThrow(/no longer supports/);
    // Terminal, so it stops projecting into every later read.
    expect(journal.get(id)?.state).toBe("failed");
    expect(journal.listPending()).toEqual([]);
    expect(outcomes).toEqual(["failed"]);
  });

  // Indexing the declarations object resolves these to `Object`, whose `apply` is
  // `Function.prototype.apply`: it returns a truthy `{}`, so the record would be removed as applied
  // with no provider call.
  it.each(["constructor", "toString", "valueOf", "hasOwnProperty"])(
    "treats the inherited name %s as a dropped kind, not a handler", async name => {
      const { id, actions, journal, host } = staleKind(name);

      await expect(actions.apply(id)).rejects.toThrow(/no longer supports/);
      expect(journal.get(id)?.state).toBe("failed");
      expect(host.ran).toEqual([]);
    });

  it("dispatches a numeric kind, which the declaration stringified", async () => {
    // `submit` reaches its definition by property access, which coerces `7` to `"7"`; a Map lookup
    // does not. Uncoerced, the set reports a kind unsupported that it had just accepted.
    const host: Host = { ran: [] };
    const journal = new ActionJournal<TaggedAction<{ 7: Sql }>>(makeKv(), { namespace: "pending" });
    const actions = defineActions<Host, { 7: Sql }>({
      7: {
        ...policy,
        delivery: "await-decision",
        describe: () => presentation,
        apply: async (payload, target) => void target.ran.push(payload.sql),
      },
    }, { fence: "none" }).bind(journal, host);

    const id = journal.allocate({ kind: 7, payload: { sql: "one" } });
    journal.markSubmitted(id);

    await actions.apply(id);
    expect(host.ran).toEqual(["one"]);
  });

  it("rebinds a journal to the first bound set, so a per-call bind still shares one queue", () => {
    const host: Host = { ran: [] };
    const journal = new ActionJournal<TaggedAction<{ execute: Sql }>>(makeKv(), { namespace: "pending" });
    const set = defineActions<Host, { execute: Sql }>({
      execute: {
        ...policy,
        delivery: "await-decision",
        describe: () => presentation,
        apply: async (payload, target) => void target.ran.push(payload.sql),
      },
    }, { fence: "none" });

    const actions = set.bind(journal, host);
    expect(set.bind(journal, host)).toBe(actions);
    expect(() => set.bind(journal, { ran: [] })).toThrow(/different host/);
  });

  it("retires a dropped kind on reject, which needs no definition", async () => {
    const { id, actions, journal, outcomes } = staleKind();

    await actions.reject(id);
    expect(journal.get(id)).toBeUndefined();
    expect(outcomes).toEqual(["rejected"]);
  });

  it("applies a fenced action under the connection that staged it", async () => {
    const { actions, journal, host } = bind({ fence: "authority" });
    // A `CredentialRead` is structurally an `ActionFence`, so the staging read passes verbatim.
    const read: CredentialRead = { identity: "id-a", generation: "gen-a" };
    const id = await actions.submit(fakeQueue(), "execute", { sql: "one" }, { fence: read });

    await actions.apply(id, { generation: "gen-a" });
    expect(host.ran).toEqual(["one"]);
    expect(journal.get(id)).toBeUndefined();
  });

  it("terminally fails a fenced action whose connection was replaced", async () => {
    const { actions, journal, host, outcomes } = bind({ fence: "authority" });
    const id = await actions.submit(
      fakeQueue(), "execute", { sql: "one" }, { fence: { generation: "gen-a" } });

    await expect(actions.apply(id, { generation: "gen-b" }))
      .rejects.toThrow(/connection that has since been replaced/);
    expect(host.ran).toEqual([]);
    expect(journal.get(id)?.state).toBe("failed");
    expect(outcomes).toEqual(["failed"]);

    // Terminal: every later attempt answers with the same message and no provider call, leaving
    // the user the move the message names.
    await expect(actions.apply(id, { generation: "gen-b" }))
      .rejects.toThrow(/connection that has since been replaced/);
    expect(host.ran).toEqual([]);
  });

  it("stores only the generation a fence declares, never the whole read", async () => {
    const { actions, journal } = bind({ fence: "authority" });
    const read: CredentialRead = { identity: "id-a", generation: "gen-a" };
    const id = await actions.submit(fakeQueue(), "execute", { sql: "one" }, { fence: read });

    expect(journal.get(id)?.fence).toEqual({ generation: "gen-a" });
  });

  it("terminally fails an unfenced record under an authority policy", async () => {
    // Only a port reaches this: `submit` refuses an unfenced authority kind, but `upgradeRecord`
    // cannot know what staged the rows it converts. Applying one would pin it to nothing.
    const { actions, journal, host } = bind({ fence: "authority" });
    const id = journal.allocate({ kind: "execute", payload: { sql: "ported" } });

    await expect(actions.apply(id, { generation: "gen-a" }))
      .rejects.toThrow(/before this gatekeeper pinned actions to an account/);

    expect(host.ran).toEqual([]);
    expect(journal.get(id)).toMatchObject({ state: "failed", undispatched: true });
  });

  it("does not let a kind named after an Object member inherit a fence policy", async () => {
    // `fenceOverrides.toString` on a plain object is `Object.prototype.toString` -- truthy, so a
    // raw lookup would skip the set's own policy and read as neither "authority" nor "none",
    // silently staging the action unfenced.
    const set = defineActions<{ ran: string[] }, { toString: Sql }>({
      toString: {
        ...policy,
        delivery: "await-decision",
        describe: () => presentation,
        apply: async () => {},
      },
    }, { fence: "authority", fenceOverrides: {} });
    const journal = new ActionJournal<TaggedAction<{ toString: Sql }>>(
      makeKv(), { namespace: "pending" });

    await expect(set.bind(journal, { ran: [] })
      .submit(fakeQueue(), "toString", { sql: "one" }))
      .rejects.toThrow(/is authority-fenced/);
  });

  it("releases a mismatched action's staging artifacts when the user rejects it", async () => {
    const { actions, journal, host, outcomes } = bind({ fence: "authority" });
    const id = await actions.submit(
      fakeQueue(), "execute", { sql: "one" }, { fence: { generation: "gen-a" } });

    await expect(actions.apply(id, { generation: "gen-b" }))
      .rejects.toThrow(/connection that has since been replaced/);
    // The handler never ran, so the rejection the message asks for still owes its cleanup.
    await actions.reject(id);
    expect(host.ran).toEqual(["rejected one"]);
    expect(journal.get(id)).toBeUndefined();
    expect(outcomes).toEqual(["failed", "rejected"]);
  });

  it("leaves a dispatched failure's cleanup to the handler that already ran", async () => {
    const { actions, journal, host } = bind({
      // `ActionApplyError` means the effect is known absent, so the handler had already undone
      // whatever it started -- it owns that cleanup, and reject only clears the record.
      apply: async () => { throw new ActionApplyError("rolled back at the provider") },
    });
    const id = await actions.submit(fakeQueue(), "execute", { sql: "one" });

    await expect(actions.apply(id)).rejects.toThrow("rolled back at the provider");
    await actions.reject(id);
    expect(host.ran).toEqual([]);
    expect(journal.get(id)).toBeUndefined();
  });

  it("refuses a fenced action with no generation to compare, leaving it pending", async () => {
    const { actions, journal, host } = bind({ fence: "authority" });
    const id = await actions.submit(
      fakeQueue(), "execute", { sql: "one" }, { fence: { generation: "gen-a" } });

    // A wiring bug, not a decision: the record must survive to be applied once apply() passes one.
    await expect(actions.apply(id)).rejects.toThrow(/pass the current generation/);
    expect(host.ran).toEqual([]);
    expect(journal.get(id)?.state).toBe("pending");

    await actions.apply(id, { generation: "gen-a" });
    expect(host.ran).toEqual(["one"]);
  });

  it("hands the handler the action-scoped git cache the overseer passed", async () => {
    const seen: ActionContext[] = [];
    const gitCache = {} as RpcStub<GitCache>;
    const { actions } = bind({ apply: async (_payload, _host, ctx) => void seen.push(ctx) });
    const id = await actions.submit(fakeQueue(), "execute", { sql: "one" });

    await actions.apply(id, { gitCache });
    expect(seen[0]?.gitCache).toBe(gitCache);
    expect(seen[0]?.fence).toBeUndefined();
  });

  it("refuses to stage a connection-fenced kind with no fence", async () => {
    // The silent omission this policy exists to catch: unfenced, an action approved under one
    // provider account applies cleanly under the next one.
    const { actions, journal } = bind({ fence: "authority" });

    await expect(actions.submit(fakeQueue(), "execute", { sql: "one" }))
      .rejects.toThrow(/authority-fenced; stage it with/);
    // Nothing staged, so no record is left behind for a later approval to find.
    expect(journal.listPending()).toEqual([]);
  });

  it("refuses a fence on a kind declared authority-independent", async () => {
    // Pinning an action nothing needed pinned makes it fail after an unrelated reconnect.
    const { actions } = bind({ fence: "none" });

    await expect(actions.submit(
      fakeQueue(), "execute", { sql: "one" }, { fence: { generation: "gen-a" } }))
      .rejects.toThrow(/declared authority-independent/);
  });

  it("lets one kind opt out of the set's policy, and holds every other to it", async () => {
    const host: Host = { ran: [] };
    const journal = new ActionJournal<TaggedAction<Actions>>(makeKv(), { namespace: "pending" });
    const actions = defineActions<Host, Actions>({
      execute: {
        ...policy,
        delivery: "continue-with-simulation",
        describe: () => presentation,
        apply: async (payload, target) => void target.ran.push(payload.sql),
      },
      publish: {
        ...policy,
        delivery: "await-decision",
        describe: () => presentation,
        apply: async (payload, target) => void target.ran.push(payload.page),
      },
    }, { fence: "authority", fenceOverrides: { publish: "none" } }).bind(journal, host);

    // The override is named one kind at a time, so opting out is always a visible decision.
    await expect(actions.submit(fakeQueue(), "publish", { page: "p" })).resolves.toBeGreaterThan(0);
    await expect(actions.submit(fakeQueue(), "execute", { sql: "one" }))
      .rejects.toThrow(/authority-fenced/);
  });

  it("fences on whatever authority the provider chose, not just a connection", async () => {
    // The comparison is opaque equality, so a provider whose actions should survive
    // re-authorization of the same account fences on a stable account id instead. Under a
    // connection generation this action would have died at the re-auth.
    const { actions, host } = bind({ fence: "authority" });
    const id = await actions.submit(
      fakeQueue(), "execute", { sql: "one" }, { fence: { generation: "account-42" } });

    await actions.apply(id, { generation: "account-42" });
    expect(host.ran).toEqual(["one"]);
  });

  it("refuses that same action once the account itself changes", async () => {
    const { actions, journal } = bind({ fence: "authority" });
    const id = await actions.submit(
      fakeQueue(), "execute", { sql: "one" }, { fence: { generation: "account-42" } });

    await expect(actions.apply(id, { generation: "account-99" }))
      .rejects.toThrow(/has since been replaced/);
    expect(journal.get(id)?.state).toBe("failed");
  });

  it("records an unknown outcome from an unclaimed definition, and says the guarantee was not held",
    async () => {
      // Non-replay rests on the pre-dispatch claim. Without one the record is still pending when
      // the handler throws, so a dying activation leaves it replayable -- record the outcome, but
      // do not let the gap pass silently.
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { actions, journal } = bind({
          claimBeforeApply: false,
          apply: async () => { throw new ActionOutcomeUnknownError("the request timed out"); },
        });
        const id = await actions.submit(fakeQueue(), "execute", { sql: "one" });

        await expect(actions.apply(id)).rejects.toThrow("the request timed out");

        expect(journal.get(id)).toMatchObject({ state: "failed", outcome: "unknown" });
        expect(logged).toHaveBeenCalled();
      } finally {
        logged.mockRestore();
      }
    });

  it("stays quiet when the definition claimed before dispatch", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { actions } = bind({
        claimBeforeApply: true,
        apply: async () => { throw new ActionOutcomeUnknownError("the request timed out"); },
      });
      const id = await actions.submit(fakeQueue(), "execute", { sql: "one" });

      await expect(actions.apply(id)).rejects.toThrow("the request timed out");
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });
});

describe("dependent actions", () => {
  type Actions = { create: { ref: string }; edit: { target: string } };
  type Host = { ran: string[] };

  function bind(overrides: {
    apply?: () => Promise<void>;
    isResolvedReference?: (host: Host, ref: string) => boolean;
  } = {}) {
    const host: Host = { ran: [] };
    const journal = new ActionJournal<TaggedAction<Actions>>(makeKv(), { namespace: "pending" });
    const set = defineActions<Host, Actions>({
      create: {
        ...policy,
        delivery: "continue-with-simulation",
        describe: () => presentation,
        // A creation both stands for the entity it will make and may target an earlier one.
        provides: payload => [payload.ref],
        dependsOn: payload => (payload.ref.startsWith("child-") ? [payload.ref.slice(6)] : []),
        apply: overrides.apply ?? (async () => {}),
        reject: async payload => void host.ran.push(`released ${payload.ref}`),
      },
      edit: {
        ...policy,
        delivery: "continue-with-simulation",
        describe: () => presentation,
        dependsOn: payload => [payload.target],
        apply: overrides.apply ?? (async () => {}),
        reject: async payload => void host.ran.push(`released edit ${payload.target}`),
      },
    }, { fence: "none", isResolvedReference: overrides.isResolvedReference ?? (() => false) });
    return { host, journal, actions: set.bind(journal, host) };
  }

  /** Allocate and mark submitted, which is the state the overseer decides on. */
  function queued(journal: ActionJournal<TaggedAction<Actions>>, action: TaggedAction<Actions>) {
    const id = journal.allocate(action);
    journal.markSubmitted(id);
    return id;
  }

  it("refuses to apply an action whose provisional reference is unresolved", async () => {
    const bound = new Set<string>();
    const { actions, journal } = bind({ isResolvedReference: (_, ref) => bound.has(ref) });
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    const edit = queued(journal, { kind: "edit", payload: { target: "~1" } });

    // Retryable and no cascade: the creation is still pending, so the dependent must survive to be
    // applied after it — passing "~1" to the provider is what must not happen.
    await expect(actions.apply(edit)).rejects.toThrow(/depends on ~1, which is not applied yet/);
    expect(journal.get(edit)?.state).toBe("pending");

    await actions.apply(create);
    bound.add("~1");
    await actions.apply(edit);
    expect(journal.get(edit)).toBeUndefined();
  });

  it("retires the actions a rejected creation strands, transitively", async () => {
    const { actions, journal } = bind();
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    const child = queued(journal, { kind: "create", payload: { ref: "child-~1" } });
    const grandchild = queued(journal, { kind: "edit", payload: { target: "child-~1" } });
    const edit = queued(journal, { kind: "edit", payload: { target: "~1" } });
    const unrelated = queued(journal, { kind: "edit", payload: { target: "~9" } });

    await actions.reject(create);

    // Each stranded record answers with a reason rather than vanishing, and stops projecting.
    for (const id of [child, grandchild, edit]) {
      expect(journal.get(id)?.state).toBe("failed");
      expect(journal.get(id)?.error)
        .toBe(`This action needed action ${create}, which did not complete.`);
    }
    expect(journal.listPending().map(({ id }) => id)).toEqual([unrelated]);
  });

  it("still owes a stranded dependent's cleanup when the user rejects it", async () => {
    const { actions, journal, host } = bind();
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    const edit = queued(journal, { kind: "edit", payload: { target: "~1" } });

    await actions.reject(create);
    expect(journal.get(edit)?.undispatched).toBe(true);

    // The dependent never reached its handler either, so the rejection it is left with still has
    // to release what staging set up for it.
    await actions.reject(edit);
    expect(host.ran).toEqual(["released ~1", "released edit ~1"]);
    expect(journal.get(edit)).toBeUndefined();
  });

  it("retires them for a terminal failure too, which no provider effect can resolve", async () => {
    const { actions, journal } = bind({
      apply: async () => { throw new ActionApplyError("the provider refused"); },
    });
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    const edit = queued(journal, { kind: "edit", payload: { target: "~1" } });

    await expect(actions.apply(create)).rejects.toThrow("the provider refused");
    expect(journal.get(edit)?.state).toBe("failed");
  });

  it("spares a dependent whose reference the provider already bound", async () => {
    // The create reached the provider, bound "~1", then failed configuring it. The reference
    // exists, so the dependent is applicable -- retiring it would destroy viable work.
    const bound = new Set<string>();
    const { actions, journal } = bind({
      isResolvedReference: (_, ref) => bound.has(ref),
      apply: async () => {
        bound.add("~1");
        throw new ActionApplyError("created, then failed to configure");
      },
    });
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    const edit = queued(journal, { kind: "edit", payload: { target: "~1" } });

    await expect(actions.apply(create)).rejects.toThrow("created, then failed to configure");
    expect(journal.get(create)?.state).toBe("failed");
    expect(journal.get(edit)?.state).toBe("pending");
  });

  it("stops the cascade at a reference the provider already bound, not just the first", async () => {
    // "child-~1" was bound by an apply that then failed retryably, so its record is pending again
    // while the entity exists. Retiring "~1" must not reach the grandchild through it.
    const bound = new Set(["child-~1"]);
    const { actions, journal } = bind({ isResolvedReference: (_, ref) => bound.has(ref) });
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    const child = queued(journal, { kind: "create", payload: { ref: "child-~1" } });
    const grandchild = queued(journal, { kind: "edit", payload: { target: "child-~1" } });

    await actions.reject(create);

    // The child still needed "~1", so it goes; the grandchild only needs an id that exists.
    expect(journal.get(child)?.state).toBe("failed");
    expect(journal.get(grandchild)?.state).toBe("pending");
  });

  it("strands only the references a terminal failure left unbound", async () => {
    const { actions, journal } = bind({
      isResolvedReference: () => false,
      apply: async () => { throw new ActionApplyError("the provider refused"); },
    });
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    const edit = queued(journal, { kind: "edit", payload: { target: "~1" } });

    await expect(actions.apply(create)).rejects.toThrow("the provider refused");
    // The reason states what the scan established, not a claim about the provider call.
    expect(journal.get(edit)?.error).toMatch(/did not complete/);
  });

  it("keeps every dependent when the handler reports an unknown outcome", async () => {
    const { actions, journal } = bind({
      apply: async () => { throw new ActionOutcomeUnknownError("the request timed out"); },
    });
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    const edit = queued(journal, { kind: "edit", payload: { target: "~1" } });

    await expect(actions.apply(create)).rejects.toThrow("the request timed out");
    // Terminal for itself, so no replay can duplicate the effect...
    expect(journal.get(create)).toMatchObject({ state: "failed", outcome: "unknown" });
    // ...but it asserts nothing about the entity the dependent names.
    expect(journal.get(edit)?.state).toBe("pending");
  });

  it("leaves dependents decidable when a claim's outcome is unknown", async () => {
    // The stored answer says the effect may have landed, so "was not applied" cannot be asserted
    // over the dependents -- the dispatch may have created the very entity they name.
    const { actions, journal } = bind();
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    const edit = queued(journal, { kind: "edit", payload: { target: "~1" } });
    // Claimed by an activation that died holding the dispatch.
    journal.markClaimed(create);

    await expect(actions.apply(create)).rejects.toThrow(APPLY_OUTCOME_UNKNOWN_MESSAGE);
    // The same classification a handler reaches by throwing `ActionOutcomeUnknownError`.
    expect(journal.get(create)).toMatchObject({ state: "failed", outcome: "unknown" });
    expect(journal.get(edit)?.state).toBe("pending");
  });

  it("clears an unknown outcome on rejection without re-running the handler's cleanup", async () => {
    // The handler ran and owns whatever it did at the provider, so the reject hook must not fire
    // as it does for a record that never reached one. Rejecting is how the user clears the slot.
    const { actions, journal, host } = bind({
      apply: async () => { throw new ActionOutcomeUnknownError("the request timed out"); },
    });
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    await expect(actions.apply(create)).rejects.toThrow("the request timed out");

    await actions.reject(create);
    expect(host.ran).toEqual([]);
    expect(journal.get(create)).toBeUndefined();
  });

  it("retires the dependents of an unknown outcome once it is rejected", async () => {
    const { actions, journal } = bind({
      apply: async () => { throw new ActionOutcomeUnknownError("the request timed out"); },
    });
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    const edit = queued(journal, { kind: "edit", payload: { target: "~1" } });
    await expect(actions.apply(create)).rejects.toThrow("the request timed out");

    // Withdrawn, nothing can bind ~1 any more, so the dependent could never apply.
    await actions.reject(create);
    expect(journal.get(edit)?.state).toBe("failed");
    expect(journal.get(edit)?.error)
      .toBe(`This action needed action ${create}, which did not complete.`);
  });

  it("retires the dependents of an orphaned claim on its first rejection", async () => {
    const { actions, journal, host } = bind();
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    const edit = queued(journal, { kind: "edit", payload: { target: "~1" } });
    const unrelated = queued(journal, { kind: "edit", payload: { target: "~9" } });
    // Claimed by an activation that died holding the dispatch.
    journal.markClaimed(create);

    await actions.reject(create);
    expect(journal.get(create)).toBeUndefined();
    expect(journal.get(edit)?.state).toBe("failed");
    expect(journal.listPending().map(({ id }) => id)).toEqual([unrelated]);
    // The claim reached its handler, so its own cleanup is not re-run.
    expect(host.ran).toEqual([]);
  });

  it("keeps the dependents of a withdrawn unknown outcome whose reference was bound", async () => {
    const { actions, journal } = bind({
      isResolvedReference: (_, ref) => ref === "~1",
      apply: async () => { throw new ActionOutcomeUnknownError("the request timed out"); },
    });
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    const edit = queued(journal, { kind: "edit", payload: { target: "~1" } });
    await expect(actions.apply(create)).rejects.toThrow("the request timed out");

    await actions.reject(create);
    expect(journal.get(edit)?.state).toBe("pending");
  });

  it("leaves dependents alone while the creation can still be retried", async () => {
    const { actions, journal } = bind({
      apply: async () => { throw new Error("provider unreachable"); },
    });
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    const edit = queued(journal, { kind: "edit", payload: { target: "~1" } });

    await expect(actions.apply(create)).rejects.toThrow("provider unreachable");
    expect(journal.listPending().map(({ id }) => id)).toEqual([create, edit]);
  });

  it("keeps dependents when the creation applies, which is what resolves their reference", async () => {
    const { actions, journal } = bind();
    const create = queued(journal, { kind: "create", payload: { ref: "~1" } });
    const edit = queued(journal, { kind: "edit", payload: { target: "~1" } });

    await actions.apply(create);
    expect(journal.listPending().map(({ id }) => id)).toEqual([edit]);
  });

  it("refuses to submit a dependent once nothing pending provides its reference", async () => {
    const { actions, journal } = bind();
    const submitAction = submitSpy();
    const queue = fakeQueue(submitAction);
    const create = await actions.submit(queue, "create", { ref: "~1" });
    // Accepted while its provider may still apply.
    const edit = await actions.submit(queue, "edit", { target: "~1" });

    await actions.reject(create);
    // Accepted, every apply would refuse it as retryable forever -- and wedge an auto-approval drain.
    await expect(actions.submit(queue, "edit", { target: "~1" }))
      .rejects.toThrow(/depends on ~1, which no pending action will create/);
    expect(submitAction).toHaveBeenCalledTimes(2);
    expect(journal.get(edit + 1)).toBeUndefined();
  });

  it("fails a dependent whose provider was rejected while it was still staged", async () => {
    const { actions, journal, host } = bind();
    let rejectCreate: (() => Promise<void>) | undefined;
    const queue = fakeQueue(vi.fn<ApprovalQueue["submitAction"]>(async () => rejectCreate?.()));
    const create = await actions.submit(queue, "create", { ref: "~1" });
    // The overseer rejects the creation while the dependent's submission is in flight, so the strand
    // cascade runs while the dependent is staged and cannot see it.
    rejectCreate = () => actions.reject(create);
    const edit = await actions.submit(queue, "edit", { target: "~1" });

    expect(journal.get(edit)).toMatchObject({
      state: "failed", undispatched: true, error: expect.stringMatching(/needed ~1/),
    });
    // The overseer holds it, so the user can still clear it, releasing what staging set up.
    await actions.reject(edit);
    expect(host.ran).toEqual(["released ~1", "released edit ~1"]);
    expect(journal.get(edit)).toBeUndefined();
  });

  it("refuses a bare reference string at the type level", () => {
    // The spelling every cascading gatekeeper's scalar reference invites. Under `Iterable<string>`
    // it compiled and cascaded over characters, stranding actions that shared one.
    type Refs = ActionDefinition<{ ref: string }, Host>;
    // @ts-expect-error - a bare string is not an array of references.
    const provides: Refs["provides"] = payload => payload.ref;
    // @ts-expect-error - and neither is a nullable one, the shape `actionPageId` returns.
    const dependsOn: Refs["dependsOn"] = payload => payload.ref || null;

    const ok: Refs["provides"] = payload => [payload.ref];
    expect(ok?.({ ref: "issue-12" })).toEqual(["issue-12"]);
    expect([provides, dependsOn].every(fn => typeof fn === "function")).toBe(true);
  });
});

describe("the stored files of an action", () => {
  const files = [{ name: "a.txt", type: "text/plain", file: { handle: "h", size: 1, digest: "d" } }];

  it("reach every hook, and stay with the record until it is settled", async () => {
    const seen: [string, unknown][] = [];
    const journal = new ActionJournal<TaggedAction<{ upload: Sql }>>(makeKv(), { namespace: "pending" });
    let lost = true;
    const actions = defineActions<undefined, { upload: Sql }>({
      upload: {
        ...policy, delivery: "await-decision", claimBeforeApply: true,
        describe: () => presentation,
        apply: async (_, __, ctx) => { seen.push(["apply", ctx.files]); if (lost) throw new ActionOutcomeUnknownError("lost"); },
        recover: async (_, __, ctx) => { seen.push(["recover", ctx.files]); return { outcome: "not-applied" }; },
        reject: async (_, __, ctx) => { seen.push(["reject", ctx.files]); },
      },
    }, { fence: "none" }).bind(journal, undefined);

    const id = await actions.submit(fakeQueue(), "upload", { sql: "one" }, { files });
    expect(journal.get(id)).toMatchObject({ state: "pending", files });
    await expect(actions.apply(id)).rejects.toThrow();
    expect(journal.get(id)).toMatchObject({ files });
    lost = false;
    await actions.reject(id);
    expect(seen.map(([hook]) => hook)).toEqual(expect.arrayContaining(["apply", "reject"]));
    for (const [, given] of seen) expect(given).toEqual(files);
  });

  it("are absent from a record and its hooks when none were given", async () => {
    const contexts: object[] = [];
    const journal = new ActionJournal<TaggedAction<{ upload: Sql }>>(makeKv(), { namespace: "pending" });
    const actions = defineActions<undefined, { upload: Sql }>({
      upload: {
        ...policy, delivery: "await-decision",
        describe: () => presentation,
        apply: async (_, __, ctx) => { contexts.push(ctx); },
      },
    }, { fence: "none" }).bind(journal, undefined);
    const id = await actions.submit(fakeQueue(), "upload", { sql: "one" });
    expect(journal.get(id)).not.toHaveProperty("files");
    await actions.apply(id);
    for (const context of contexts) expect(context).not.toHaveProperty("files");
  });
});
