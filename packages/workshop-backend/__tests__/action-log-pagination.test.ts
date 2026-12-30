import { describe, expect, it, vi } from "vitest";
import type { RpcStub } from "capnweb";
import type { ActionLogEntry, ActionsSubscriber } from "@gadgets/workshop-shared/api";
import { ACTION_HISTORY_PAGE_DEFAULT_LIMIT, ACTION_REPLAY_PAGE_SIZE } from "../src/overseer.js";
import type { GatekeeperCaller } from "../src/storage-schema/overseer-storage.js";
import { makeMockStorage } from "./mock-storage.js";
import {
  FIXTURE_EPOCH, makeActionStorage, makePreIndexActionStorage, openFakeOverseer, putAction,
} from "./fixtures.js";

vi.mock("capnweb-validate", () => ({ validateRpc: () => () => undefined, skipRpcValidation: () => () => undefined }));

// Hand-rolled ActionsSubscriber stub. `events` interleaves entry ids with "ready", so tests can
// assert both content and ordering of the delivered stream.
function makeSubscriber(entry?: (record: ActionLogEntry) => Promise<void>) {
  let events: Array<number | "ready"> = [];
  let subscriber = {
    entry: entry ?? (async (record: ActionLogEntry) => { events.push(record.id); }),
    ready: async () => { events.push("ready"); },
    dup: () => subscriber,
    onRpcBroken: () => {},
    [Symbol.dispose]: () => {},
  };
  return { subscriber: subscriber as unknown as RpcStub<ActionsSubscriber>, events };
}

describe("subscribeToActions", () => {
  it("delivers adds and resolutions live, in stream order", async () => {
    let storage = makeActionStorage();
    let client = await openFakeOverseer(storage);
    let { subscriber, events } = makeSubscriber();

    using _sub = await client.subscribeToActions(subscriber);
    putAction(storage, 0);
    let record = storage.actions.get(0)!;
    record.state = "approved";
    storage.actions.put(record);

    expect(events).toEqual(["ready", 0, 0]);  // the add, then the resolving update
  });

  it("replays only the changed records, in change-time order, however large the log", async () => {
    let storage = makeActionStorage();
    for (let id = 0; id < 550; id++) putAction(storage, id, { state: "approved" });
    // Two records resolved after the cutoff, in the opposite of id order.
    putAction(storage, 7, { state: "approved", appliedAt: new Date(FIXTURE_EPOCH + 2000) });
    putAction(storage, 3, { state: "approved", appliedAt: new Date(FIXTURE_EPOCH + 3000) });
    let client = await openFakeOverseer(storage);
    let { subscriber, events } = makeSubscriber();

    using _sub = await client.subscribeToActions(subscriber, new Date(FIXTURE_EPOCH + 1000));
    expect(events).toEqual([7, 3, "ready"]);
  });

  it("replays a whole batch tied at the cutoff instant, each record once", async () => {
    // The frozen clock stamps whole batches with one instant; an exclusive bound would lose the
    // siblings of the last-seen record.
    let instant = new Date(FIXTURE_EPOCH + 100);
    let storage = makeActionStorage();
    putAction(storage, 0, { state: "approved" });  // predates the instant
    putAction(storage, 1, { createdAt: instant });
    putAction(storage, 2, { createdAt: instant });
    // Changed twice within the instant: one index key, so one delivery of the final state.
    putAction(storage, 3, { createdAt: instant, appliedAt: instant });
    putAction(storage, 3, { createdAt: instant, appliedAt: instant, state: "approved" });
    let client = await openFakeOverseer(storage);
    let entries: ActionLogEntry[] = [];
    let { subscriber } = makeSubscriber(async record => { entries.push(record); });

    using _sub = await client.subscribeToActions(subscriber, instant);
    expect(entries.map(e => e.id)).toEqual([1, 2, 3]);
    expect(entries[2].state).toBe("approved");
  });

  it("hands records changing mid-replay to the live stream and still terminates", async () => {
    let storage = makeActionStorage();
    // Two pages, so the sweep is parked mid-replay while the gate holds the first page open.
    for (let id = 0; id <= ACTION_REPLAY_PAGE_SIZE; id++) putAction(storage, id);
    let client = await openFakeOverseer(storage);
    let release!: () => void;
    let gate = new Promise<void>(resolve => { release = resolve; });
    let { subscriber, events } = makeSubscriber(async record => {
      events.push(record.id);
      await gate;
    });

    let pending = client.subscribeToActions(subscriber, new Date(0));
    let newId = ACTION_REPLAY_PAGE_SIZE + 100;
    putAction(storage, newId);  // changes past the sweep's fixed end key
    release();
    using _sub = await pending;

    // Delivered once, by the live subscription; the replay ends at its end key.
    expect(events.filter(id => id === newId)).toEqual([newId]);
    expect(events.at(-1)).toBe("ready");
    expect(events.length).toBe(ACTION_REPLAY_PAGE_SIZE + 3);  // replayed pages + live add + ready
  });

  it("replays a hook toggled after the cutoff, carrying the toggled state", async () => {
    let storage = makeActionStorage();
    putAction(storage, 0, { type: "bindHook", state: "pending" });
    // The mock kv structuredClones every write, which a live controller stub wouldn't survive,
    // so serve disableHook()'s boundHooks reads from a hand-rolled view instead.
    let hook = {
      id: 7, actionId: 0, gatekeeperId: 1, enabled: true,
      controller: { disable: async () => {} },
    };
    let client = await openFakeOverseer({
      ...storage,
      boundHooks: {
        get: (id: number) => (id === hook.id ? hook : undefined),
        put: (record: typeof hook) => Object.assign(hook, record),
      },
    });
    await client.disableHook(hook.id);  // stamps appliedAt = now on the bindHook action record

    let entries: ActionLogEntry[] = [];
    let { subscriber } = makeSubscriber(async record => { entries.push(record); });
    // Cutoff after creation (fixture epoch) but before the toggle (wall clock).
    using _sub = await client.subscribeToActions(subscriber, new Date(FIXTURE_EPOCH + 100));
    expect(entries.map(e => e.id)).toEqual([0]);
    expect(entries[0]).toMatchObject({ type: "bindHook", enabled: false });
  });

  it("rejects the resume replay when the subscriber fails mid-sweep", async () => {
    let storage = makeActionStorage();
    // More than one page, so the failure must also stop the sweep from advancing.
    for (let id = 0; id <= ACTION_REPLAY_PAGE_SIZE; id++) putAction(storage, id);
    let client = await openFakeOverseer(storage);
    let entries = 0;
    let { subscriber, events } = makeSubscriber(async () => {
      ++entries;
      throw new Error("entry failed");
    });

    // Each page's delivery is awaited, so the rejection surfaces directly, before ready().
    await expect(client.subscribeToActions(subscriber, new Date(0)))
        .rejects.toThrow("entry failed");
    expect(events).not.toContain("ready");
    expect(entries).toBeLessThanOrEqual(ACTION_REPLAY_PAGE_SIZE);
  });

  it("stops delivering after the subscription is disposed", async () => {
    let storage = makeActionStorage();
    putAction(storage, 0);
    let client = await openFakeOverseer(storage);
    let { subscriber, events } = makeSubscriber();

    let sub = await client.subscribeToActions(subscriber);
    sub[Symbol.dispose]();
    await scheduler.wait(0);  // let the stub's disposer run
    putAction(storage, 1);

    expect(events).toEqual(["ready"]);
  });
});

describe("listActions", () => {
  it("says who asked: an agent, a gadget's code, a hook firing into a gadget, or a person",
      async () => {
    let storage = makeActionStorage();
    let callers: GatekeeperCaller[] = [
      { from: "gadget", gadgetId: 10, chatId: 1 },
      { from: "hook", gadgetId: 11 },
      { from: "agent", chatId: 2 },
      // Written before workspaces held several gadgets: whose is not known.
      { from: "gadget" },
      { from: "user" },
    ];
    for (let [id, caller] of callers.entries()) {
      putAction(storage, id);
      storage.actions.put({ ...storage.actions.get(id)!, caller });
    }
    let client = await openFakeOverseer(storage);

    let page = await client.listActions();
    expect(page.entries.map(({ id, from, chatId, gadgetId }) => ({ id, from, chatId, gadgetId })))
        .toEqual([
          { id: 4, from: "user", chatId: undefined, gadgetId: undefined },
          { id: 3, from: "gadget", chatId: undefined, gadgetId: undefined },
          { id: 2, from: "agent", chatId: 2, gadgetId: undefined },
          { id: 1, from: "hook", chatId: undefined, gadgetId: 11 },
          { id: 0, from: "gadget", chatId: 1, gadgetId: 10 },
        ]);
  });

  it("returns sparse matches in one full page, however much history buries them", async () => {
    let storage = makeActionStorage();
    // A few observations buried under far more history than the old design's per-call scan cap:
    // the index-backed read must surface them in ONE call, with no cursor dance.
    putAction(storage, 0, { type: "observation", state: "approved" });
    putAction(storage, 1, { type: "observation", state: "rejected" });
    for (let id = 2; id < 550; id++) putAction(storage, id, { state: "approved" });
    let client = await openFakeOverseer(storage);

    let page = await client.listActions({ filter: "observation" });
    expect(page.entries.map(e => e.id)).toEqual([1, 0]);
    expect(page.nextBeforeId).toBeUndefined();
  });

  it("reports a stored description that predates the verdict as not auto-approvable", async () => {
    let storage = makeActionStorage();
    storage.actions.put({
      id: 0, gatekeeperId: 1, caller: { from: "agent", chatId: 1 },
      createdAt: new Date(FIXTURE_EPOCH), state: "pending", type: "action", action: 0,
      description: { title: "Edit", description: "Edits.", implementsRevert: false },
    });
    putAction(storage, 1);
    let client = await openFakeOverseer(storage);

    let { entries } = await client.listActions();
    expect(entries).toMatchObject([
      { id: 1, type: "action", description: { autoApprovable: true } },
      { id: 0, type: "action", description: { autoApprovable: false } },
    ]);
  });

  it("names the chat each entry was made from, and none for a hook firing", async () => {
    let storage = makeActionStorage();
    let callers: GatekeeperCaller[] = [
      { from: "agent", chatId: 1 }, { from: "gadget", chatId: 2 }, { from: "gadget" },
      { from: "hook" },
    ];
    callers.forEach((caller, id) => {
      putAction(storage, id);
      storage.actions.put({ ...storage.actions.get(id)!, caller });
    });
    let client = await openFakeOverseer(storage);

    let { entries } = await client.listActions();
    expect(entries.map(e => [e.id, e.chatId])).toEqual(
        [[3, undefined], [2, undefined], [1, 2], [0, 1]]);
  });

  it("pages without overlap or gaps", async () => {
    let storage = makeActionStorage();
    let expected: number[] = [];
    for (let id = 0; id < 130; id++) {
      // Mixed states, so the "all" pages span records with differing byHistoryFilter keys.
      putAction(storage, id, { state: id % 4 === 0 ? "pending" : "approved" });
      expected.unshift(id);
    }
    let client = await openFakeOverseer(storage);

    let ids: number[] = [];
    let beforeId: number | undefined;
    do {
      let page = await client.listActions({ beforeId });
      ids.push(...page.entries.map(e => e.id));
      beforeId = page.nextBeforeId;
    } while (beforeId !== undefined);

    expect(ids).toEqual(expected);
  });

  it("applies the default limit and reports more history", async () => {
    let storage = makeActionStorage();
    let total = ACTION_HISTORY_PAGE_DEFAULT_LIMIT + 10;
    for (let id = 0; id < total; id++) putAction(storage, id, { state: "approved" });
    let client = await openFakeOverseer(storage);

    let first = await client.listActions();
    expect(first.entries.length).toBe(ACTION_HISTORY_PAGE_DEFAULT_LIMIT);
    expect(first.nextBeforeId).toBe(total - ACTION_HISTORY_PAGE_DEFAULT_LIMIT);

    let second = await client.listActions({ beforeId: first.nextBeforeId });
    expect(second.entries.length).toBe(10);
    expect(second.nextBeforeId).toBeUndefined();
  });

  it("rejects an invalid beforeId", async () => {
    let client = await openFakeOverseer(makeActionStorage());

    await expect(client.listActions({ beforeId: -1 })).rejects.toThrow("Invalid beforeId");
  });
});

describe("listActions with the pending filter", () => {
  it("returns pendings of any type newest-first across gatekeepers, excluding resolved",
      async () => {
    let storage = makeActionStorage();
    putAction(storage, 0, { gatekeeperId: 2 });
    putAction(storage, 1, { state: "approved" });
    putAction(storage, 2, { type: "bindHook", state: "pending", gatekeeperId: 1 });
    putAction(storage, 3, { state: "rejected" });
    putAction(storage, 4, { gatekeeperId: 3 });
    let client = await openFakeOverseer(storage);

    // The index groups by gatekeeper; the page must still be one id-ordered (descending) stream.
    let page = await client.listActions({ filter: "pending" });
    expect(page.entries.map(e => e.id)).toEqual([4, 2, 0]);
    expect(page.nextBeforeId).toBeUndefined();
  });

  it("pages to exhaustion without overlap or gaps", async () => {
    let storage = makeActionStorage();
    let expected: number[] = [];
    for (let id = 0; id < ACTION_HISTORY_PAGE_DEFAULT_LIMIT * 2 + 30; id++) {
      let pending = id % 3 !== 0;
      putAction(storage, id, { state: pending ? "pending" : "approved", gatekeeperId: id % 4 });
      if (pending) expected.unshift(id);
    }
    let client = await openFakeOverseer(storage);

    let ids: number[] = [];
    let beforeId: number | undefined;
    do {
      let page = await client.listActions({ filter: "pending", beforeId });
      expect(page.entries.length).toBeLessThanOrEqual(ACTION_HISTORY_PAGE_DEFAULT_LIMIT);
      ids.push(...page.entries.map(e => e.id));
      beforeId = page.nextBeforeId;
    } while (beforeId !== undefined);

    expect(ids).toEqual(expected);
  });

  it("sees records written before the indexes existed once a rebuild backfills them", async () => {
    // Mirrors the version-3 and version-8 migrations: records predate the index declarations, so
    // each index starts empty until a migration's rebuild() runs.
    let mock = makeMockStorage();
    let legacy = makePreIndexActionStorage(mock);
    putAction(legacy, 0);
    putAction(legacy, 1, { state: "approved" });
    putAction(legacy, 2);
    putAction(legacy, 3, { type: "observation", state: "rejected" });

    let storage = makeActionStorage(mock);
    storage.actions.pendingByGatekeeper.rebuild();
    storage.actions.byHistoryFilter.rebuild();
    storage.actions.byLastChanged.rebuild();
    storage.actions.pendingByBranch.rebuild();
    let client = await openFakeOverseer(storage);

    // Every filter serves the legacy records.
    expect((await client.listActions({ filter: "pending" })).entries.map(e => e.id))
        .toEqual([2, 0]);
    expect((await client.listActions()).entries.map(e => e.id)).toEqual([3, 2, 1, 0]);
    expect((await client.listActions({ filter: "action" })).entries.map(e => e.id))
        .toEqual([2, 1, 0]);
    expect((await client.listActions({ filter: "observation" })).entries.map(e => e.id))
        .toEqual([3]);

    // Resolving a backfilled record must not throw on any index's update.
    let record = storage.actions.get(2)!;
    record.state = "approved";
    record.appliedAt = new Date(FIXTURE_EPOCH + 100);
    storage.actions.put(record);
    expect((await client.listActions({ filter: "pending" })).entries.map(e => e.id)).toEqual([0]);
    expect((await client.listActions()).entries.map(e => e.id)).toEqual([3, 2, 1, 0]);

    // The resume replay serves the backfilled records too.
    let { subscriber, events } = makeSubscriber();
    using _sub = await client.subscribeToActions(subscriber, new Date(FIXTURE_EPOCH + 3));
    expect(events).toEqual([3, 2, "ready"]);
  });
});
