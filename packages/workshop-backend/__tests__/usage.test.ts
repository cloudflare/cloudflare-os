import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type {
  AdminUsageGadgetFilter, AdminUsageGadgetSort, AdminUsagePeopleSort, AdminUsagePurpose,
  AdminUsageTier, AdminUsageWorkspaceFilter, AdminUsageWorkspaceSort,
} from "@gadgets/workshop-shared/api";
import type { UserDirectoryDurableObject } from "../src/user-directory.js";
import type { UsageDurableObject } from "../src/usage.js";
import {
  UsageStore, usageWindow, type DirectoryCounts, type DirectoryPerson, type UsageEvent,
  type UsageMessage, type UsageRow, type WorkspaceSnapshot,
} from "../src/usage-store.js";
import {
  accountRequest, modelUse, USAGE_FLUSH_DELAY_MS, UsageRecorder, type ModelUse, type PendingUsage,
  type UsageSink,
} from "../src/usage-recorder.js";
// Load the whole backend (the pool's `main`) up front, as user-directory.test.ts does.
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER_DIRECTORY: DurableObjectNamespace<UserDirectoryDurableObject>;
    TEST_USAGE: DurableObjectNamespace<UsageDurableObject>;
  }
}

// Noon UTC on Saturday 12 December 2026: a 7-day window is 6-12 December, the one before it
// 29 November to 5 December.
const NOW = Date.UTC(2026, 11, 12, 12);
const NO_DIRECTORY: DirectoryCounts = {
  users: 0, workspaces: 0,
  workspacesCreated: { value: 0, previous: 0 },
};

// Runs `body` with a fresh store of its own.
function withStore<T>(body: (store: UsageStore) => T): Promise<T> {
  return runInDurableObject(env.TEST_USAGE.getByName(crypto.randomUUID()),
      (_instance, state) => body(new UsageStore(state.storage.sql)));
}

// What a workspace owned by `owner` says it is, holding `gadgets` gadgets "1", "2" and so on,
// each made on `created`.
function about(gadgets: number, owner = "ada@example.com", title = "Workspace",
               created = "2026-12-01"): WorkspaceSnapshot {
  return { title, owner, gadgets: Array.from({ length: gadgets }, (_, i) => ({
    gadgetId: String(i + 1), title: `Gadget ${i + 1}`, created })) };
}

// Records what workspace `workspaceId` reports, as its recorder sends it: `events`, then what it
// is (`about`), if given.
function report(store: UsageStore, workspaceId: string, events: UsageEvent[],
                about?: WorkspaceSnapshot): void {
  if (events.length > 0) store.record({ workspaceId, type: "events", events });
  if (about) store.record({ workspaceId, type: "about", about });
}

// `items`, facts of type `type`.
function facts<T extends UsageEvent["type"]>(
    type: T, items: Omit<Extract<UsageEvent, { type: T }>, "type">[]): UsageEvent[] {
  return items.map(item => ({ type, ...item }) as UsageEvent);
}

function row(day: string, userId: string, fields: Partial<UsageRow> = {}): UsageEvent {
  return {
    type: "model", day, userId, model: "claude-sonnet-5-5", purpose: "chat", calls: 1, turns: 0,
    input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0, confirmedCost: 0, ...fields,
  };
}

describe("usageWindow", () => {
  it("covers the last `days` UTC days through today, and as many before", () => {
    expect(usageWindow(7, NOW)).toMatchObject({
      days: 7, from: "2026-12-06", to: "2026-12-12", previousFrom: "2026-11-29",
      previousTo: "2026-12-05", fromMs: Date.UTC(2026, 11, 6), endMs: Date.UTC(2026, 11, 13),
      previousFromMs: Date.UTC(2026, 10, 29),
    });
    expect(usageWindow(1, Date.UTC(2026, 11, 12, 23, 59))).toMatchObject(
        { from: "2026-12-12", to: "2026-12-12", previousFrom: "2026-12-11" });
  });
});

describe("UsageStore", () => {
  it("counts active people and workspaces per window, beside the directory's counts", async () => {
    let overview = await withStore(store => {
      store.recordActive("ada@example.com", "2026-12-03");
      // A second session the same day counts the day once.
      store.recordActive("ada@example.com", "2026-12-10");
      store.recordActive("ada@example.com", "2026-12-10");
      store.recordActive("grace@example.com", "2026-12-11");
      report(store, "w1",
          [{ type: "opened", day: "2026-12-04" }, { type: "opened", day: "2026-12-12" }]);
      return store.overview(7, NOW, {
        users: 3, workspaces: 2,
        workspacesCreated: { value: 1, previous: 1 },
      }, [{ id: "ada@example.com", name: "Ada" }, { id: "grace@example.com", name: "Grace" },
        // Joined yesterday and active on neither day.
        { id: "linus@example.com", name: "Linus", created: NOW - 86_400_000 }]);
    });
    expect(overview.people).toEqual({
      total: 3, active: { value: 2, previous: 1 }, weeklyActive: 2, monthlyActive: 2,
      builders: { value: 0, previous: 0 }, chattedOnly: { value: 0, previous: 0 },
      gadgetsOnly: { value: 0, previous: 0 }, signedInOnly: { value: 2, previous: 1 },
      reachBuilders: { value: 0, previous: 0 },
      // Ada on 2 and Grace on 1 of the last 28 days: occasional, short of engaged (weekly, 4 of
      // 28). Linus joined yesterday and has not been active: inactive, and new to the count of
      // accounts made in the last 28 days, though not a week ago.
      engaged: { value: 0, previous: 0 },
      tiers: { new: 0, frequent: 0, weekly: 0, occasional: 2, inactive: 1 }, neverActive: 1,
      droppedOff: 0, created: { value: 1, previous: 0 },
    });
    expect(overview.workspaces).toEqual({
      total: 2, active: { value: 1, previous: 1 }, created: { value: 1, previous: 1 },
    });
    expect(overview.trackingSince).toBe("2026-12-03");
    expect(overview.byDay.map(day => day.active)).toEqual([0, 0, 0, 0, 1, 1, 0]);
    // Ada's 3 December counts her through the 9th, her 10th on; Grace from the 11th.
    expect(overview.byDay.map(day => day.weeklyActive)).toEqual([1, 1, 1, 1, 1, 2, 2]);
  });

  it("judges tiers and engagement on the last 28 days, and an account under 28 days old new",
      async () => {
    let overview = await withStore(store => {
      let day = (ago: number) => new Date(NOW - ago * 86_400_000).toISOString().slice(0, 10);
      // 16, 4 and 8 days of the last 28; then 2 of a 3-day-old account, new however active.
      for (let ago = 0; ago < 16; ago++) store.recordActive("frequent@example.com", day(ago));
      for (let ago = 0; ago < 4; ago++) store.recordActive("weekly@example.com", day(ago * 7));
      for (let ago = 0; ago < 8; ago++) store.recordActive("engaged@example.com", day(ago * 3));
      store.recordActive("new@example.com", day(0));
      store.recordActive("new@example.com", day(1));
      // Active 40 days ago alone.
      store.recordActive("gone@example.com", day(40));
      return store.overview(7, NOW, NO_DIRECTORY, [
        "frequent", "weekly", "engaged", "gone"].map(name => ({ id: `${name}@example.com`, name }))
          .concat({ id: "new@example.com", name: "new", created: NOW - 2 * 86_400_000 }));
    });
    expect(overview.people.tiers)
        .toEqual({ new: 1, frequent: 1, weekly: 2, occasional: 0, inactive: 1 });
    // Frequent and weekly, never new: frequent's 16 days, weekly's 4 and engaged's 8; a window
    // back, frequent's 9 and engaged's 5 still, weekly's 3 not.
    expect(overview.people.engaged).toEqual({ value: 3, previous: 2 });
    expect(overview.people.engaged.value)
        .toBe(overview.people.tiers.frequent + overview.people.tiers.weekly);
    expect(overview.people.monthlyActive).toBe(4);
  });

  it("counts a person active on a window's first or last day, and not one a day outside", async () => {
    // Each person active on one day, 0 to 39 days ago, so that every window from 1 to 20 days
    // starts and ends on some person's day, inside a byte of the bitmaps and on its edge.
    let actual = await withStore(store => {
      for (let ago = 0; ago < 40; ago++) {
        store.recordActive(`person-${ago}@example.com`, new Date(NOW - ago * 86_400_000)
            .toISOString().slice(0, 10));
      }
      return Array.from({ length: 20 }, (_, i) =>
        store.overview(i + 1, NOW, NO_DIRECTORY).people.active);
    });
    expect(actual).toEqual(Array.from({ length: 20 }, (_, i) => ({ value: i + 1, previous: i + 1 })));
  });

  it("counts the people active in any window as their days say, however their days fall",
      async () => {
    // 30 people, each active on a scattered set of the last 70 days (a fixed pseudo-random one),
    // counted for every window from 1 to 35 days and the one before it.
    let days = Array.from({ length: 30 }, (_, person) =>
      Array.from({ length: 70 }, (_, ago) => ago).filter(ago =>
        ((person + 3) * 7919 * (ago + 11)) % 13 < 2 + person % 5));
    let day = (ago: number) => new Date(NOW - ago * 86_400_000).toISOString().slice(0, 10);
    let actual = await withStore(store => {
      days.forEach((agos, person) => {
        for (let ago of agos) store.recordActive(`p${person}@example.com`, day(ago));
      });
      return Array.from({ length: 35 }, (_, i) =>
        store.overview(i + 1, NOW, NO_DIRECTORY).people.active);
    });
    let within = (low: number, high: number) =>
      days.filter(agos => agos.some(ago => ago >= low && ago <= high)).length;
    expect(actual).toEqual(Array.from({ length: 35 }, (_, i) =>
      ({ value: within(0, i), previous: within(i + 1, 2 * i + 1) })));
  });

  it("keeps what the window before counted until usage arrives for one of its days", async () => {
    let [first, second, third] = await withStore(store => {
      store.recordActive("ada@example.com", "2026-12-01");
      let read = () => store.overview(7, NOW, NO_DIRECTORY).people;
      let before = read();
      // A day of the window before: counted at once. A day of this window keeps what was kept.
      store.recordActive("bob@example.com", "2026-12-02");
      let after = read();
      report(store, "w1", facts("gadgetOpened",
          [{ day: "2026-12-12", gadgetId: "1", userId: "dee@example.com", other: true }]),
          about(1, "cy@example.com"));
      return [before, after, read()];
    });
    expect(first.active).toEqual({ value: 0, previous: 1 });
    expect(second.active).toEqual({ value: 0, previous: 2 });
    expect(second.droppedOff).toBe(2);
    expect(third).toMatchObject({ active: { value: 1, previous: 2 },
      gadgetsOnly: { value: 1, previous: 0 }, reachBuilders: { value: 1, previous: 0 } });
  });

  it("works out the next day's comparisons ahead for the window lengths read", async () => {
    let tomorrow = NOW + 86_400_000;
    let [prepared, read] = await withStore(store => {
      store.recordActive("ada@example.com", "2026-12-05");
      store.overview(7, NOW, NO_DIRECTORY);
      store.prepareDay(tomorrow);
      let sql = (store as unknown as { sql: SqlStorage }).sql;
      let kept = sql.exec<{ key: string; through: number }>(
        "SELECT key, through FROM window_memo").toArray();
      return [kept, store.overview(7, tomorrow, NO_DIRECTORY).people.active];
    });
    expect(prepared).toEqual([{ key: "before:7", through: expect.any(Number) }]);
    // 30 November to 6 December, Ada's 5th among them.
    expect(read).toEqual({ value: 0, previous: 1 });
  });

  it("rolls usage up on write and reports spend by model, purpose and day", async () => {
    let overview = await withStore(store => {
      report(store, "w1", [
        row("2026-12-12", "ada@example.com", { turns: 1, calls: 0, input: 0, output: 0 }),
        row("2026-12-12", "ada@example.com", { cost: 1.5, confirmedCost: 1.5, cacheRead: 900 }),
      ]);
      // A second batch for the same key adds to it.
      report(store, "w1", [
        row("2026-12-12", "ada@example.com", { cost: 0.5 }),
        row("2026-12-11", "grace@example.com", { purpose: "automation", turns: 1, cost: 2 }),
        row("2026-12-01", "ada@example.com", { model: "gpt-5.2", cost: 4 }),
        row("2026-11-20", "ada@example.com", { purpose: "housekeeping", cost: 0.25 }),
      ]);
      return store.overview(7, NOW, NO_DIRECTORY);
    });
    expect(overview.spend.total).toEqual({ value: 4, previous: 4 });
    expect(overview.spend.confirmed).toBe(1.5);
    // December so far is 8 dollars over 12 days, carried on to 31.
    expect(overview.spend.month).toEqual({ month: "2026-12", toDate: 8, projected: 20.6667 });
    expect(overview.spend.byModel).toEqual([
      { model: "claude-sonnet-5-5", cost: 4, calls: 3, inputTokens: 1200, outputTokens: 30 },
    ]);
    expect(overview.spend.byPurpose).toEqual([
      { purpose: "chat", cost: 2 }, { purpose: "agent", cost: 0 },
      { purpose: "automation", cost: 2 }, { purpose: "gadget", cost: 0 },
      { purpose: "housekeeping", cost: 0 },
    ]);
    // A chat turn makes a chatter, not a builder: building is merging, making or publishing.
    expect(overview.people.chattedOnly).toEqual({ value: 1, previous: 0 });
    expect(overview.people.builders).toEqual({ value: 0, previous: 0 });
    let bySource = (chat: number, automation: number) => [
      { purpose: "chat", cost: chat }, { purpose: "agent", cost: 0 },
      { purpose: "automation", cost: automation }, { purpose: "gadget", cost: 0 },
      { purpose: "housekeeping", cost: 0 }];
    let noCalls = ["chat", "agent", "automation", "gadget"].map(source => ({ source, calls: 0 }));
    expect(overview.byDay.slice(-2)).toEqual([
      // An automation's turn makes no active day; a chat turn does.
      { day: "2026-12-11", active: 0, weeklyActive: 0, builders: 0, chatters: 0, gadgetUsers: 0,
        spend: 2, spendBySource: bySource(0, 2), connectionCalls: 0,
        connectionCallsBySource: noCalls },
      { day: "2026-12-12", active: 1, weeklyActive: 1, builders: 0, chatters: 1, gadgetUsers: 0,
        spend: 2, spendBySource: bySource(2, 0), connectionCalls: 0,
        connectionCallsBySource: noCalls },
    ]);
  });

  it("lists the most spent-on models and sums the rest as other", async () => {
    let { byModel } = (await withStore(store => {
      report(store, "w1", Array.from({ length: 10 }, (_, i) =>
        row("2026-12-12", "ada@example.com", { model: `model-${i}`, cost: 10 - i })));
      return store.overview(7, NOW, NO_DIRECTORY);
    })).spend;
    expect(byModel.map(model => model.model)).toEqual(
        ["model-0", "model-1", "model-2", "model-3", "model-4", "model-5", "model-6", "other"]);
    expect(byModel[7]).toMatchObject({ cost: 3 + 2 + 1, calls: 3 });
  });

  it("counts gadgets made, held, opened and opened by others", async () => {
    let overview = await withStore(store => {
      // Made on the 12th, the 12th and the 1st; then on the 12th and the 1st.
      let made = (days: string[]) => ({ title: "Workspace", owner: "ada@example.com",
        gadgets: days.map((created, i) => ({ gadgetId: String(i + 1), title: `Gadget ${i + 1}`,
          created })) });
      report(store, "w1", [...facts("gadgetCreated", [
        { day: "2026-12-12", userId: "ada@example.com", count: 2 },
        { day: "2026-12-01", userId: "ada@example.com", count: 1 },
      ]), ...facts("gadgetOpened", [
        { day: "2026-12-11", gadgetId: "1", userId: "ada@example.com", other: false },
        { day: "2026-12-12", gadgetId: "1", userId: "bob@example.com", other: true },
        { day: "2026-12-01", gadgetId: "2", userId: "ada@example.com", other: false },
      ])], made(["2026-12-12", "2026-12-12", "2026-12-01"]));
      // A gadget opened twice in a day by the same person counts once.
      report(store, "w2", facts("gadgetOpened", [
        { day: "2026-12-12", gadgetId: "1", userId: "ada@example.com", other: false },
        { day: "2026-12-12", gadgetId: "1", userId: "ada@example.com", other: false },
      ]), about(1));
      // A later list replaces the earlier one; the gadgets that exist are those counted made.
      report(store, "w2", facts("gadgetCreated",
          [{ day: "2026-12-12", userId: "ada@example.com", count: 1 }]),
          made(["2026-12-12", "2026-12-01"]));
      return store.overview(7, NOW, NO_DIRECTORY);
    });
    expect(overview.gadgets).toEqual({
      // Their makers not named, so not known.
      total: 5, created: { value: 3, previous: 2 }, createdWithoutMaker: 3, used: { value: 2, previous: 1 },
      usedByOthers: { value: 1, previous: 0 }, users: { value: 2, previous: 1 },
      runs: { value: 0, previous: 0 },
    });
    expect(overview.byDay.slice(-2).map(day => day.gadgetUsers)).toEqual([1, 2]);
  });

  it("pages the directory's people, the window's active ones first, by any sort", async () => {
    let people: DirectoryPerson[] = [
      { id: "cy@example.com", name: "Cy" },
      { id: "bob@example.com", name: "bob" },
      { id: "ada@example.com", name: "Ada" },
      // Active long ago: listed with the inactive.
      { id: "dee@example.com", name: "Dee" },
    ];
    let page = (sort: AdminUsagePeopleSort, offset = 0, limit = 10, listed = people,
                direction: "asc" | "desc" = sort === "name" ? "asc" : "desc") =>
      withStore(store => {
        store.recordActive("ada@example.com", "2026-12-11");
        store.recordActive("ada@example.com", "2026-12-12");
        store.recordActive("bob@example.com", "2026-12-07");
        store.recordActive("dee@example.com", "2026-11-01");
        report(store, "w1", [
          row("2026-12-12", "bob@example.com", { turns: 2, cost: 3, model: "gpt-5.2" }),
          row("2026-12-11", "bob@example.com", { cost: 1 }),
          row("2026-12-10", "ada@example.com", { turns: 1, cost: 1 }),
          // Before the window: no part of it.
          row("2026-11-01", "ada@example.com", { cost: 100 }),
          ...facts("gadgetCreated", ["1", "2"].map(gadgetId =>
            ({ day: "2026-12-10", userId: "ada@example.com", count: 1, gadgetId }))),
          ...facts("gadgetOpened", [
            { day: "2026-12-10", gadgetId: "1", userId: "ada@example.com", other: false },
            { day: "2026-12-11", gadgetId: "2", userId: "ada@example.com", other: false },
            { day: "2026-12-11", gadgetId: "1", userId: "bob@example.com", other: true },
          ]),
        ], about(2, "ada@example.com", "Workspace", "2026-12-10"));
        report(store, "w2",
            [row("2026-12-12", "bob@example.com", { turns: 1, cost: 0.5, purpose: "automation" })]);
        // A copy of a blueprint Bob published.
        report(store, "w3", facts("blueprintUsed", [{ blueprintId: "b", title: "B",
          author: { id: "bob@example.com", name: "bob" }, day: "2026-12-12",
          userId: "cy@example.com", kind: "workspace" }]));
        return store.people({ days: 7, sort, direction, offset, limit }, NOW, listed,
            id => id === "ada@example.com");
      });

    expect(await page("spend", 0, 2)).toEqual({ total: 4, next: 2, people: [
      // Workspaces count any spend charged to them (w2's is an automation); turns, chat turns.
      // Active on the 7th (a session), 11th (a gadget opened) and 12th (a chat turn); the
      // automation's turn on the 12th counts no day.
      { id: "bob@example.com", name: "bob", isAdmin: false, lastActive: "2026-12-12",
        activeDays: 3, tier: "occasional", workspaces: 2, turns: 2, spend: 4.5,
        topModel: "gpt-5.2", gadgetsBuilt: 0, gadgetsUsed: 1, peopleReached: 0,
        blueprintCopies: 1 },
      // Bob opened a gadget of Ada's workspace. Her 10th (a turn, a build, an opening) is active
      // with no session that day.
      { id: "ada@example.com", name: "Ada", isAdmin: true, lastActive: "2026-12-12",
        activeDays: 3, tier: "occasional", workspaces: 1, turns: 1, spend: 1,
        topModel: "claude-sonnet-5-5", gadgetsBuilt: 2, gadgetsUsed: 2, peopleReached: 1,
        blueprintCopies: 0 },
    ] });
    // Tied, the one active more lately first.
    expect(await page("spend", 2, 2)).toEqual({ total: 4, people: [
      { id: "dee@example.com", name: "Dee", isAdmin: false, lastActive: "2026-11-01",
        activeDays: 0, tier: "inactive", workspaces: 0, turns: 0, spend: 0, gadgetsBuilt: 0,
        gadgetsUsed: 0, peopleReached: 0, blueprintCopies: 0 },
      { id: "cy@example.com", name: "Cy", isAdmin: false, activeDays: 0, tier: "inactive",
        workspaces: 0, turns: 0, spend: 0, gadgetsBuilt: 0, gadgetsUsed: 0, peopleReached: 0,
        blueprintCopies: 0 },
    ] });
    let ids = async (sort: AdminUsagePeopleSort, listed = people,
                     direction?: "asc" | "desc") =>
      (await page(sort, 0, 10, listed, direction)).people.map(person => person.id.split("@")[0]);
    // Tied on days, by spend.
    expect(await ids("activeDays")).toEqual(["bob", "ada", "dee", "cy"]);
    // Ada and Bob both last active on the 12th, tied on days, by spend.
    expect(await ids("lastActive")).toEqual(["bob", "ada", "dee", "cy"]);
    // Cy, never active, is last either way.
    expect(await ids("lastActive", people, "asc")).toEqual(["bob", "ada", "dee", "cy"]);
    expect(await ids("name")).toEqual(["ada", "bob", "cy", "dee"]);
    expect(await ids("turns")).toEqual(["bob", "ada", "dee", "cy"]);
    expect(await ids("workspaces")).toEqual(["bob", "ada", "dee", "cy"]);
    expect(await ids("gadgetsBuilt")).toEqual(["ada", "bob", "dee", "cy"]);
    expect(await ids("gadgetsUsed")).toEqual(["ada", "bob", "dee", "cy"]);
    expect(await ids("peopleReached")).toEqual(["ada", "bob", "dee", "cy"]);
    expect(await ids("blueprintCopies")).toEqual(["bob", "ada", "dee", "cy"]);
    // Either way, the active come first.
    expect(await ids("spend", people, "asc")).toEqual(["ada", "bob", "dee", "cy"]);
    expect(await ids("name", people, "desc")).toEqual(["bob", "ada", "dee", "cy"]);
    // Only those the directory lists, as for a query.
    expect(await ids("name", [people[1]])).toEqual(["bob"]);
  });

  it("names blueprints by ref, and estimates build cost, adapting cost and what copies saved",
      async () => {
    let { blueprints, overview } = await withStore(store => {
      // Making the blueprint cost 10 dollars, all before it was published.
      report(store, "source", [
        row("2026-12-01", "ada@example.com", { cost: 10 }),
        { type: "published", day: "2026-12-01", blueprintId: "secret-id", title: "Expense Tracker",
          author: { id: "ada@example.com", name: "Ada" }, workspaceCreated: "2026-12-01" },
      ]);
      // Later spend there is not part of it.
      report(store, "source", [row("2026-12-12", "ada@example.com", { cost: 5 })]);
      // Two new workspaces from it in the window, adapting for 2 and 14 dollars, and one before.
      let use = (workspaceId: string, day: string, userId: string) => report(store, workspaceId, [{
            type: "blueprintUsed", blueprintId: "secret-id", title: "Old title", day, userId,
            kind: "workspace" }]);
      use("w1", "2026-12-08", "bob@example.com");
      report(store, "w1", [
        row("2026-12-07", "bob@example.com", { cost: 50 }),  // before it was made: not adapting
        row("2026-12-08", "bob@example.com", { cost: 2 }),
      ]);
      use("w2", "2026-12-10", "cy@example.com");
      report(store, "w2", [row("2026-12-11", "cy@example.com", { cost: 14 })]);
      use("w3", "2026-12-01", "cy@example.com");
      // Ada copying her own, adapting it for 4 dollars: a copy, and no saving.
      use("w5", "2026-12-11", "ada@example.com");
      report(store, "w5", [row("2026-12-12", "ada@example.com", { cost: 4 })]);
      // A blueprint published elsewhere, used once by an agent.
      report(store, "w4", facts("blueprintUsed", [{ blueprintId: "other-id",
        title: "Standup Notes", day: "2026-12-12", userId: "bob@example.com", kind: "added",
        author: { id: "dee@example.com", name: "Dee" } }]));
      return {
        blueprints: store.blueprints(7, NOW), overview: store.overview(7, NOW, NO_DIRECTORY),
      };
    });
    expect(blueprints).toEqual([
      { ref: 1, title: "Expense Tracker", author: { id: "ada@example.com", name: "Ada" },
        bundled: false, instantiations: { value: 3, previous: 1 }, adopters: 3, buildCost: 10,
        adaptCost: 6.6667, saved: 20, authorCopies: 1,
        lastUsed: "2026-12-11", byDay: [0, 0, 1, 0, 1, 1, 0] },
      { ref: 2, title: "Standup Notes", author: { id: "dee@example.com", name: "Dee" },
        bundled: false, instantiations: { value: 1, previous: 0 }, adopters: 1, adaptCost: 0,
        authorCopies: 0, lastUsed: "2026-12-12", byDay: [0, 0, 0, 0, 0, 0, 1] },
    ]);
    expect(JSON.stringify(blueprints)).not.toContain("-id");
    expect(overview.blueprints).toEqual({ created: { value: 0, previous: 1 },
      instantiations: { value: 4, previous: 1 }, saved: 20 });
  });

  it("leaves out the build cost of a blueprint from a workspace older than the records", async () => {
    let [blueprint] = await withStore(store => {
      store.recordActive("ada@example.com", "2026-12-11");
      report(store, "old", [
        { type: "blueprintUsed", blueprintId: "b", title: "B", day: "2026-12-12",
          userId: "ada@example.com", kind: "applied" },
        { type: "published", day: "2026-12-12", blueprintId: "b", title: "B",
          author: { id: "ada@example.com", name: "Ada" }, workspaceCreated: "2026-11-12" },
      ]);
      return store.blueprints(7, NOW);
    });
    expect(blueprint.buildCost).toBeUndefined();
    expect(blueprint.saved).toBeUndefined();
  });

  it("counts blueprints first published in the window, leaving bundled ones out", async () => {
    let created = await withStore(store => {
      let publish = (workspaceId: string, day: string, blueprintId: string) =>
        report(store, workspaceId, facts("published", [{ day, blueprintId, title: blueprintId,
          author: { id: "ada@example.com", name: "Ada" } }]));
      publish("w1", "2026-12-10", "new");
      publish("w1", "2026-12-12", "new");  // published again: still counted once
      publish("w2", "2026-12-03", "older");
      publish("w3", "2026-12-11", "older");  // first published before the window
      publish("w4", "2026-11-20", "oldest");  // before both windows
      // A bundled blueprint, as its metadata names it.
      store.record({ workspaceId: "w5", type: "events", events: facts("published", [{
        day: "2026-12-11", blueprintId: "bundled", title: "Bundled",
        author: { id: "ada@example.com", name: "Ada" } }]) },
        new Map([["bundled", { title: "Bundled", bundled: true }]]));
      // A blueprint only used, never published here.
      report(store, "w6", facts("blueprintUsed", [{ blueprintId: "elsewhere", title: "Elsewhere",
        day: "2026-12-12", userId: "bob@example.com", kind: "added" }]));
      return store.overview(7, NOW, NO_DIRECTORY).blueprints.created;
    });
    expect(created).toEqual({ value: 1, previous: 1 });
  });

  it("lists workspaces with their members, spend, turns and gadgets, filtered and sorted",
      async () => {
    let read = await withStore(store => {
      report(store, "w1", [
        row("2026-12-10", "ada@example.com", { turns: 3, cost: 4 }),
        row("2026-12-01", "ada@example.com", { purpose: "automation", cost: 1 }),
        { type: "opened", day: "2026-12-11" },
      ], { ...about(2, "ada@example.com", "Budget", "2026-12-10"), created: "2026-12-01",
        sharing: "shared", members: ["bob@example.com", "cy@example.com", "ada@example.com"] });
      report(store, "w2", [row("2026-12-02", "bob@example.com", { cost: 2 })],
        { ...about(1, "bob@example.com", "Archive", "2026-11-01"), created: "2026-11-01" });
      report(store, "w3", [
        row("2026-12-12", "cy@example.com", { turns: 1 }),
        { type: "opened", day: "2026-12-12" },
      ], { ...about(0, "cy@example.com", "Launch plan"), sharing: "link" });
      report(store, "w4", [row("2026-12-12", "ada@example.com", { cost: 9 })],
        { ...about(1, "ada@example.com", "Gone"), deleted: true });
      let names = new Map([["ada@example.com", "Ada"], ["bob@example.com", "Bob"]]);
      let titles = (options: { sort?: AdminUsageWorkspaceSort; direction?: "asc" | "desc";
          filter?: AdminUsageWorkspaceFilter; query?: string } = {}) =>
        store.workspaces({ days: 7, sort: options.sort ?? "spend",
          direction: options.direction ?? "desc", query: options.query ?? "", offset: 0,
          limit: 50, ...options.filter && { filter: options.filter } }, NOW, names)
          .workspaces.map(workspace => workspace.title);
      let page = store.workspaces({ days: 7, sort: "spend", direction: "desc", query: "",
        offset: 0, limit: 1 }, NOW, names);
      return {
        page, detail: store.workspace(page.workspaces[0]!.ref, 7, NOW, names),
        bySpend: titles(), byTitle: titles({ sort: "title", direction: "asc" }),
        byMembers: titles({ sort: "members" }), byGadgets: titles({ sort: "gadgets" }),
        byLastActive: titles({ sort: "lastActive", direction: "asc" }),
        byCreated: titles({ sort: "created" }),
        shared: titles({ filter: "shared" }), dormant: titles({ filter: "dormant" }),
        ownerInactive: titles({ filter: "ownerInactive" }), search: titles({ query: "BOB" }),
      };
    });
    expect(read.page).toEqual({ total: 3, next: 1, workspaces: [{
      ref: 1, title: "Budget", owner: { id: "ada@example.com", name: "Ada" }, members: 3,
      sharing: "shared", spend: { value: 4, previous: 1 }, gadgets: 2, gadgetsNew: 2, turns: 3,
      lastActive: "2026-12-11", created: "2026-12-01",
    }] });
    expect(read.detail.members).toEqual([{ id: "ada@example.com", name: "Ada" },
      { id: "bob@example.com", name: "Bob" }, { id: "cy@example.com", name: "cy@example.com" }]);
    expect(read.detail.gadgets).toEqual([{ ref: 1, title: "Gadget 1" }, { ref: 2, title: "Gadget 2" }]);
    expect(read.detail.byDay.slice(-3)).toEqual([{ day: "2026-12-10", spend: 4, turns: 3 },
      { day: "2026-12-11", spend: 0, turns: 0 }, { day: "2026-12-12", spend: 0, turns: 0 }]);
    // Ties by spend go by turns; the deleted workspace is left out.
    expect(read.bySpend).toEqual(["Budget", "Launch plan", "Archive"]);
    expect(read.byTitle).toEqual(["Archive", "Budget", "Launch plan"]);
    expect(read.byMembers).toEqual(["Budget", "Launch plan", "Archive"]);
    expect(read.byGadgets).toEqual(["Budget", "Archive", "Launch plan"]);
    // One never opened comes last either way.
    expect(read.byLastActive).toEqual(["Budget", "Launch plan", "Archive"]);
    expect(read.byCreated).toEqual(["Budget", "Archive", "Launch plan"]);
    expect(read.shared).toEqual(["Budget", "Launch plan"]);
    expect(read.dormant).toEqual(["Archive"]);
    expect(read.ownerInactive).toEqual(["Archive"]);
    expect(read.search).toEqual(["Archive"]);
  });

  it("counts connection calls by vendor, source, resource type and action kind", async () => {
    let { connections, overview } = await withStore(store => {
      let call = (day: string, vendor: string, fields: object = {}) => ({
        day, vendor, source: "chat" as const, userId: "ada@example.com", resource: "issue",
        calls: 1, kind: "action" in fields ? "action" as const : "read" as const,
        ...fields,
      });
      report(store, "w1", facts("connectionCall", [
        call("2026-12-12", "github", { calls: 3 }),
        call("2026-12-12", "github", { action: "Create issue", source: "automation" }),
        call("2026-12-11", "github", { resource: "repository", source: "gadget", calls: 2 }),
        call("2026-12-01", "github", { calls: 4 }),
        call("2026-12-12", "websearch", { resource: "search", userId: "bob@example.com" }),
      ]));
      report(store, "w2", [
        ...facts("connectionCall",
            [call("2026-12-10", "github", { userId: "bob@example.com", source: "agent" })]),
        ...facts("gadgetRun", [{ day: "2026-12-12", gadgetId: "1", runs: 3 },
          { day: "2026-12-02", gadgetId: "1", runs: 1 }]),
      ]);
      return { connections: store.connections(7, NOW), overview: store.overview(7, NOW, NO_DIRECTORY) };
    });
    // Each day's calls by source, as the deployment's chart stacks them.
    let sources = (chat: number, agent: number, automation: number, gadget: number) => [
      { source: "chat", calls: chat }, { source: "agent", calls: agent },
      { source: "automation", calls: automation }, { source: "gadget", calls: gadget }];
    expect(overview.byDay.slice(-3).map(day => day.connectionCallsBySource)).toEqual(
        [sources(0, 1, 0, 0), sources(0, 0, 0, 2), sources(4, 0, 1, 0)]);
    expect(overview.gadgets.runs).toEqual({ value: 3, previous: 1 });
    expect(connections).toEqual([
      { vendorId: "github", calls: { value: 7, previous: 4 },
        bySource: [{ source: "chat", calls: 3 }, { source: "agent", calls: 1 },
          { source: "automation", calls: 1 }, { source: "gadget", calls: 2 }],
        people: 2, workspaces: 2, actions: 1, reads: 6,
        topResourceTypes: [{ name: "issue", calls: 5 }, { name: "repository", calls: 2 }],
        topActions: [{ name: "Create issue", calls: 1 }], byDay: [0, 0, 0, 0, 1, 2, 4] },
      { vendorId: "websearch", calls: { value: 1, previous: 0 },
        bySource: [{ source: "chat", calls: 1 }, { source: "agent", calls: 0 },
          { source: "automation", calls: 0 }, { source: "gadget", calls: 0 }],
        people: 1, workspaces: 1, actions: 0, reads: 1,
        topResourceTypes: [{ name: "search", calls: 1 }],
        topActions: [], byDay: [0, 0, 0, 0, 0, 0, 1] },
    ]);
  });

  it("folds months older than the longest window and the one before it, which reads never reach",
      async () => {
    // The 15th of each of the 12 months to 12 December 2026, for two people.
    let history = Array.from({ length: 12 }, (_, i) => {
      let day = new Date(Date.UTC(2025, 11 + i, 15)).toISOString().slice(0, 10);
      return { workspaceId: `w${i % 2}`, day, events: [{ type: "opened", day },
        row(day, "ada@example.com", { turns: 2, cost: 1, model: i < 6 ? "gpt-5.2" : "m" }),
        row(day, "bob@example.com", { cost: 0.5, purpose: "gadget" }),
        { type: "gadgetCreated", day, userId: "ada@example.com", count: 1 },
        { type: "gadgetOpened", day, gadgetId: "1", userId: "bob@example.com", other: true },
        { type: "connectionCall", day, vendor: "github", source: "chat",
          userId: "ada@example.com", kind: "read", resource: "issue", calls: 2 },
      ] satisfies UsageEvent[] };
    });
    let people: DirectoryPerson[] = [
      { id: "ada@example.com", name: "Ada" }, { id: "bob@example.com", name: "Bob" },
    ];
    let reads = (store: UsageStore) => [7, 30, 90].map(days => ({
      overview: store.overview(days, NOW, NO_DIRECTORY),
      people: store.people({ days, sort: "gadgetsUsed", direction: "desc", offset: 0, limit: 10 },
          NOW, people),
      gadgets: store.gadgets({ days, sort: "opens", direction: "desc", query: "", offset: 0,
        limit: 10 }, NOW),
      blueprints: store.blueprints(days, NOW),
      connections: store.connections(days, NOW),
    }));
    let { before, after, folded, again } = await withStore(store => {
      for (let { workspaceId, day, events } of history) {
        store.recordActive("ada@example.com", day);
        report(store, workspaceId, events, about(1));
      }
      report(store, "w0", facts("blueprintUsed", [{ blueprintId: "b", title: "B",
        day: "2025-12-15", userId: "bob@example.com", kind: "workspace" }]));
      let before = reads(store);
      let folded = 0;
      while (store.fold(NOW)) folded++;
      return { before, after: reads(store), folded, again: store.fold(NOW) };
    });
    // December 2025 to May 2026 end 180 days or more before 12 December 2026.
    expect(folded).toBe(6);
    expect(again).toBe(false);
    // Folding changes nothing a window reads, and every window and the one before it are exact.
    expect(after).toEqual(before);
    // September to November in the 90 days, July and August in the 90 before.
    expect(after[2].overview.spend.total).toEqual({ value: 3 * 1.5, previous: 2 * 1.5 });
    expect(after[2].overview.gadgets.used.value).toBe(2);
    expect(after[2].people.people.find(person => person.id === "ada@example.com")).toMatchObject(
        { activeDays: 3, turns: 6, spend: 3, workspaces: 2 });
    expect(after[2].connections[0].calls.value).toBe(6);
  });

  it("counts builders, reach, stickiness, drop-off and actions", async () => {
    let overview = await withStore(store => {
      // Ada is active every day of the window and the week before, Bob three days of it, Cy only
      // the week before.
      for (let i = 0; i < 14; i++) {
        store.recordActive("ada@example.com",
            new Date(Date.UTC(2026, 10, 29 + i)).toISOString().slice(0, 10));
      }
      for (let day of ["2026-12-06", "2026-12-08", "2026-12-10"]) {
        store.recordActive("bob@example.com", day);
      }
      store.recordActive("cy@example.com", "2026-12-01");
      // Ada merges a change and Bob only chats; Bob opens Ada's gadget.
      report(store, "w1", [
        { type: "built", day: "2026-12-10", userId: "ada@example.com" },
        row("2026-12-11", "bob@example.com", { turns: 3, cost: 6 }),
        row("2026-12-11", "ada@example.com", { cost: 2, purpose: "agent" }),
        { type: "gadgetOpened", day: "2026-12-11", gadgetId: "1", userId: "bob@example.com",
          other: true },
        ...facts("connectionCall", [{ day: "2026-12-11", vendor: "google", source: "automation",
          userId: "ada@example.com", kind: "action", action: "Send email", calls: 2 },
        { day: "2026-12-11", vendor: "google", source: "chat", userId: "bob@example.com",
          calls: 5 }]),
      ], about(1, "ada@example.com", "Ada's"));
      report(store, "w2", [row("2026-12-12", "bob@example.com", { cost: 1 })],
          about(0, "bob@example.com", "Bob's"));
      return store.overview(7, NOW, { ...NO_DIRECTORY, users: 4 },
          ["ada", "bob", "cy", "dee"].map(name => ({ id: `${name}@example.com`, name })));
    });
    // Bob's chat turn on the 11th is a fourth active day of his.
    expect(overview.people).toMatchObject({
      active: { value: 2, previous: 2 }, weeklyActive: 2, monthlyActive: 3,
      builders: { value: 1, previous: 0 }, chattedOnly: { value: 1, previous: 0 },
      gadgetsOnly: { value: 0, previous: 0 }, signedInOnly: { value: 0, previous: 2 },
      reachBuilders: { value: 1, previous: 0 },
      // Ada on 14 of the last 28 days and Bob on 4, weekly; a week ago, Ada on 7 alone.
      engaged: { value: 2, previous: 1 },
      tiers: { new: 0, frequent: 0, weekly: 2, occasional: 1, inactive: 1 }, droppedOff: 1,
    });
    expect(overview.spend).toMatchObject({
      perActivePerson: 4.5, topPeopleShare: { people: 2, share: 1 },
    });
    expect(overview.spend).not.toHaveProperty("topWorkspaces");
    expect(overview.connections).toEqual(
        { calls: { value: 7, previous: 0 }, actionsTaken: { value: 2, previous: 0 } });
    expect(overview.dataThrough).toBeTypeOf("number");
  });

  it("lists the gadgets that exist, with their use, by any sort", async () => {
    let page = (sort: "usersBesidesOwner" | "opens" | "lastUsed", query = "",
                filter?: AdminUsageGadgetFilter, direction: "asc" | "desc" = "desc") =>
      withStore(store => {
        report(store, "w1", [
          ...facts("gadgetOpened", [
            { day: "2026-12-10", gadgetId: "1", userId: "ada@example.com", other: false },
            { day: "2026-12-11", gadgetId: "1", userId: "bob@example.com", other: true },
            { day: "2026-12-11", gadgetId: "2", userId: "ada@example.com", other: false },
            { day: "2026-12-12", gadgetId: "2", userId: "ada@example.com", other: false },
            { day: "2026-12-12", gadgetId: "3", userId: "ada@example.com", other: false },
          ]),
          { type: "gadgetRun", day: "2026-12-12", gadgetId: "2", runs: 3 },
          { type: "connectionCall", day: "2026-12-12", vendor: "github", source: "gadget",
            userId: "ada@example.com", kind: "read", gadgetId: "2", calls: 1 },
          row("2026-12-12", "ada@example.com", { cost: 4 }),
        ], { title: "Team", owner: "ada@example.com",
          gadgets: [
            { gadgetId: "1", title: "Standup", output: "document", created: "2026-12-01",
              sharing: "link", collaborators: 3 },
            { gadgetId: "2", title: "Expenses", created: "2026-12-05" },
          ] });
        // Cy's workspace: a gadget no one opened, its owner last here a month ago.
        store.recordActive("cy@example.com", "2026-11-10");
        report(store, "w2", [], { title: "Old", owner: "cy@example.com",
          gadgets: [{ gadgetId: "1", title: "Forgotten", created: "2026-11-01" }] });
        return store.gadgets(
            { days: 7, sort, direction, query, offset: 0, limit: 10, filter },
            NOW, new Map([["ada@example.com", "Ada"]]));
      });
    let owner = { id: "ada@example.com", name: "Ada" };
    // Gadget 3, which the workspace does not list, is gone.
    let { gadgets, total } = await page("usersBesidesOwner");
    expect(total).toBe(3);
    expect(gadgets.slice(0, 2)).toEqual([
      { ref: 1, title: "Standup", output: "document", workspaceTitle: "Team", workspaceRef: 1,
        owner, created: "2026-12-01", lastUsed: "2026-12-11", opens: 2, users: 2,
        usersBesidesOwner: 1, runs: 0, workspaceSpend: 4, services: [], sharing: "link",
        collaborators: 3 },
      { ref: 2, title: "Expenses", workspaceTitle: "Team", workspaceRef: 1, owner,
        created: "2026-12-05",
        lastUsed: "2026-12-12", opens: 2, users: 1, usersBesidesOwner: 0, runs: 3,
        workspaceSpend: 4, services: [{ vendorId: "github" }], sharing: "private",
        collaborators: 0 },
    ]);
    let titles = async (...args: Parameters<typeof page>) =>
      (await page(...args)).gadgets.map(gadget => gadget.title);
    expect(await titles("lastUsed")).toEqual(["Expenses", "Standup", "Forgotten"]);
    // Never opened, Forgotten is last either way.
    expect(await titles("lastUsed", "", undefined, "asc"))
        .toEqual(["Standup", "Expenses", "Forgotten"]);
    expect(await titles("opens", "expen")).toEqual(["Expenses"]);
    expect((await page("opens", "ada")).total).toBe(2);
    expect(await titles("opens", "", "used")).toEqual(["Standup", "Expenses"]);
    expect(await titles("opens", "", "unused")).toEqual(["Forgotten"]);
    expect(await page("opens", "", "ownerInactive")).toMatchObject(
        { total: 1, gadgets: [{ title: "Forgotten" }] });
  });

  it("lists the people of one tier, or those who dropped off", async () => {
    let pages = await withStore(store => {
      store.recordActive("ada@example.com", "2026-12-11");
      // Active in the window before alone: dropped off.
      store.recordActive("cy@example.com", "2026-12-01");
      store.recordActive("dee@example.com", "2026-12-12");
      let people: DirectoryPerson[] = [
        { id: "ada@example.com", name: "Ada" }, { id: "bob@example.com", name: "Bob" },
        { id: "cy@example.com", name: "Cy" },
        { id: "dee@example.com", name: "Dee", created: NOW - 3 * 86_400_000 },
      ];
      let ids = (options: { tier?: AdminUsageTier; droppedOff?: boolean }) => {
        let page = store.people({ days: 7, sort: "name", direction: "asc", offset: 0, limit: 10,
          ...options }, NOW, people, () => false);
        return [page.total, ...page.people.map(person => person.name)];
      };
      return [ids({ tier: "occasional" }), ids({ tier: "new" }), ids({ tier: "inactive" }),
        ids({ droppedOff: true }), ids({ tier: "new", droppedOff: true })];
    });
    expect(pages).toEqual([[2, "Ada", "Cy"], [1, "Dee"], [1, "Bob"], [1, "Cy"], [0]]);
  });

  it("names each gadget's maker, whose gadgets built add up to the gadgets made", async () => {
    let read = await withStore(store => {
      store.recordActive("ada@example.com", "2026-12-10");
      // Bob builds in Ada's workspace; the third gadget's maker went unrecorded.
      report(store, "w1", facts("gadgetCreated", [
        { day: "2026-12-12", userId: "ada@example.com", count: 1, gadgetId: "1" },
        { day: "2026-12-11", userId: "bob@example.com", count: 1, gadgetId: "2" },
        { day: "2026-12-10", userId: "ada@example.com", count: 1 }]),
      { title: "Ada's", owner: "ada@example.com",
        gadgets: [{ gadgetId: "1", title: "Hers", created: "2026-12-12" },
          { gadgetId: "2", title: "Bob's", created: "2026-12-11" },
          { gadgetId: "3", title: "Unknown", created: "2026-12-10" }] });
      let people: DirectoryPerson[] = [{ id: "ada@example.com", name: "Ada" },
        { id: "bob@example.com", name: "Bob" }];
      let names = new Map(people.map(person => [person.id, person.name]));
      return {
        overview: store.overview(7, NOW, NO_DIRECTORY, people),
        built: store.people({ days: 7, sort: "name", direction: "asc", offset: 0, limit: 10 },
            NOW, people).people.map(person => person.gadgetsBuilt),
        page: store.gadgets({ days: 7, sort: "created", direction: "desc", query: "", offset: 0,
          limit: 10 }, NOW, names),
      };
    });
    expect(read.overview.gadgets).toMatchObject(
        { created: { value: 3 }, createdWithoutMaker: 1 });
    expect(read.built).toEqual([1, 1]);
    expect(read.page.gadgets.map(gadget => [gadget.title, gadget.owner?.name, gadget.maker?.name]))
        .toEqual([["Hers", "Ada", "Ada"], ["Bob's", "Ada", "Bob"], ["Unknown", "Ada", undefined]]);
    // A store that kept both from its start: since usage was first recorded.
    expect(read.page).toMatchObject(
        { makersSince: "2026-12-10", gadgetCallsSince: "2026-12-10" });
  });

  it("lists the gadgets each overview figure counts, by runs too, ties broken by use", async () => {
    let read = await withStore(store => {
      let gadget = (gadgetId: string, title: string, created: string) =>
        ({ gadgetId, title, created });
      let open = (day: string, gadgetId: string, userId = "ada@example.com") =>
        ({ day, gadgetId, userId, other: userId !== "ada@example.com" });
      report(store, "w1", [
        ...facts("gadgetOpened", [open("2026-12-12", "1"),
          open("2026-12-12", "1", "bob@example.com"), open("2026-12-11", "2"),
          open("2026-12-12", "4")]),
        { type: "gadgetRun", day: "2026-12-12", gadgetId: "3", runs: 3 },
      ], { title: "Team", owner: "ada@example.com",
        gadgets: [gadget("1", "Made, shared", "2026-12-12"), gadget("2", "Old", "2026-12-01"),
          gadget("3", "Runs alone", "2026-12-10"), gadget("4", "Older", "2026-11-01")] });
      // Opened by someone else, made in the window, then deleted: counted nowhere.
      report(store, "w2", facts("gadgetOpened", [open("2026-12-12", "1", "ada@example.com")]),
          { title: "Bob's", owner: "bob@example.com",
        gadgets: [gadget("1", "Gone", "2026-12-11")] });
      report(store, "w2", [], { title: "Bob's", owner: "bob@example.com",
        gadgets: [] });
      let titles = (filter?: AdminUsageGadgetFilter, sort: AdminUsageGadgetSort = "usersBesidesOwner") =>
        store.gadgets({ days: 7, sort, direction: "desc", query: "", offset: 0, limit: 10, filter },
            NOW).gadgets.map(row => row.title);
      return {
        gadgets: store.overview(7, NOW, NO_DIRECTORY).gadgets,
        all: titles(), made: titles("madeInWindow"), used: titles("used"),
        others: titles("usedByOthers"), runsAlone: titles("runsNotOpened"),
        byRuns: titles(undefined, "runs"),
      };
    });
    expect(read.gadgets).toMatchObject({ created: { value: 2 }, used: { value: 3 },
      usedByOthers: { value: 1 } });
    expect(read.made).toEqual(["Made, shared", "Runs alone"]);
    expect(read.used).toEqual(["Made, shared", "Older", "Old"]);
    expect(read.others).toEqual(["Made, shared"]);
    expect(read.runsAlone).toEqual(["Runs alone"]);
    // Opened by others first; then Older and Old, tied on opens, by the last day opened.
    expect(read.all).toEqual(["Made, shared", "Older", "Old", "Runs alone"]);
    expect(read.byRuns[0]).toBe("Runs alone");
  });

  it("lists the people spending on one model or source, by that spend, and the engaged",
      async () => {
    let read = await withStore(store => {
      for (let day of ["2026-12-01", "2026-12-05", "2026-12-09", "2026-12-12"]) {
        store.recordActive("ada@example.com", day);
      }
      store.recordActive("bob@example.com", "2026-12-12");
      report(store, "w1", [
        row("2026-12-12", "ada@example.com", { cost: 5 }),
        row("2026-12-12", "bob@example.com", { cost: 1 }),
        row("2026-12-11", "bob@example.com", { cost: 2, model: "gpt-5.2", purpose: "automation" }),
        row("2026-12-11", "cy@example.com", { cost: 3, model: "gpt-5.2" }),
      ]);
      let people: DirectoryPerson[] = ["ada", "bob", "cy", "dee"]
        .map(name => ({ id: `${name}@example.com`, name }));
      let list = (options: { model?: string; source?: AdminUsagePurpose; engaged?: boolean }) =>
        store.people({ days: 7, sort: "spend", direction: "desc", offset: 0, limit: 10,
          ...options }, NOW, people).people.map(person => [person.name, person.spendOn]);
      return { model: list({ model: "gpt-5.2" }), source: list({ source: "automation" }),
        chat: list({ source: "chat" }), engaged: list({ engaged: true }) };
    });
    // Bob is active and Cy not, so Bob first, whatever they spent.
    expect(read.model).toEqual([["bob", 2], ["cy", 3]]);
    expect(read.source).toEqual([["bob", 2]]);
    expect(read.chat).toEqual([["ada", 5], ["bob", 1], ["cy", 3]]);
    // Ada, active 4 of the last 28 days, is weekly.
    expect(read.engaged).toEqual([["ada", undefined]]);
  });

  it("reads one gadget's and one connection's use, and counts gadgets by how they are shared",
      async () => {
    let read = await withStore(store => {
      let call = (day: string, vendor: string, fields: object = {}) => ({
        day, vendor, source: "gadget" as const, userId: "ada@example.com", gadgetId: "1",
        calls: 1, kind: "action" in fields ? "action" as const : "read" as const,
        ...fields,
      });
      report(store, "w1", [
        ...facts("gadgetOpened", [
          { day: "2026-12-11", gadgetId: "1", userId: "ada@example.com", other: false },
          { day: "2026-12-11", gadgetId: "1", userId: "bob@example.com", other: true },
          { day: "2026-12-12", gadgetId: "1", userId: "ada@example.com", other: false },
        ]),
        { type: "gadgetRun", day: "2026-12-12", gadgetId: "1", runs: 2 },
        ...facts("connectionCall", [
          call("2026-12-12", "github", { calls: 3 }),
          call("2026-12-11", "github", { userId: "bob@example.com", action: "Create issue" }),
          call("2026-12-12", "google"),
          // Not the gadget's own.
          call("2026-12-12", "github", { source: "chat", gadgetId: undefined, calls: 5 }),
        ]),
      ], { title: "Team", owner: "ada@example.com",
        gadgets: [
          { gadgetId: "1", title: "Standup", created: "2026-12-01", sharing: "link",
            collaborators: 3 },
          { gadgetId: "2", title: "Expenses", created: "2026-12-05", sharing: "shared",
            collaborators: 1 },
          { gadgetId: "3", title: "Notes", created: "2026-12-05" },
        ] });
      let names = new Map([["ada@example.com", "Ada"]]);
      let page = (sharing?: "shared") => store.gadgets({ days: 7, sort: "opens",
        direction: "desc", query: "", offset: 0, limit: 10, sharing }, NOW, names);
      let missing = "";
      try {
        store.gadget(99, 7, NOW);
      } catch (error) {
        missing = String(error);
      }
      return {
        all: page(), shared: page("shared"), gadget: store.gadget(1, 7, NOW, names),
        connection: store.connection("github", 7, NOW, names),
        none: store.connection("slack", 7, NOW), missing,
      };
    });
    let ada = { id: "ada@example.com", name: "Ada" };
    expect(read.all).toMatchObject({ total: 3, bySharing: { private: 1, shared: 1, link: 1 } });
    // The counts stay those of every way.
    expect(read.shared).toMatchObject({ total: 1, gadgets: [{ title: "Expenses" }],
      bySharing: { private: 1, shared: 1, link: 1 } });

    expect(read.gadget.gadget).toMatchObject({ ref: 1, title: "Standup", opens: 3, runs: 2 });
    expect(read.gadget.byDay).toHaveLength(7);
    expect(read.gadget.byDay.slice(-2)).toEqual([
      { day: "2026-12-11", opens: 2, runs: 0 }, { day: "2026-12-12", opens: 1, runs: 2 }]);
    expect(read.gadget.connections).toEqual([
      { vendorId: "github", reads: 3, actions: 1 }, { vendorId: "google", reads: 1, actions: 0 }]);
    expect(read.missing).toContain("No gadget has that ref.");

    let sources = (chat: number, gadget: number) => [
      { source: "chat", calls: chat }, { source: "agent", calls: 0 },
      { source: "automation", calls: 0 }, { source: "gadget", calls: gadget }];
    expect(read.connection.connection).toMatchObject(
        { vendorId: "github", calls: { value: 9, previous: 0 } });
    expect(read.connection.topPeople).toEqual([
      { person: ada, calls: 8, actions: 0 },
      { person: { id: "bob@example.com", name: "bob@example.com" }, calls: 1, actions: 1 },
    ]);
    expect(read.connection.topGadgets).toEqual([{ ref: 1, title: "Standup",
      workspaceTitle: "Team", workspaceRef: 1, owner: ada, calls: 4, bySource: sources(0, 4) }]);
    expect(read.connection.byDay.slice(-2)).toEqual([
      { day: "2026-12-11", calls: 1, bySource: sources(0, 1) },
      { day: "2026-12-12", calls: 8, bySource: sources(5, 3) },
    ]);
    // A vendor never called answers with nothing.
    expect(read.none).toMatchObject({ connection: { vendorId: "slack", calls: { value: 0,
      previous: 0 } }, topPeople: [], topGadgets: [] });
    expect(read.none.byDay).toHaveLength(7);
  });

  it("reads who made gadgets from one blueprint, and each copy, by ref", async () => {
    let read = await withStore(store => {
      let use = (day: string, userId: string, kind: "workspace" | "added" | "applied") =>
        ({ blueprintId: "b", title: "Tracker", day, userId, kind });
      report(store, "w1", facts("blueprintUsed", [use("2026-12-08", "bob@example.com", "workspace"),
          use("2026-12-10", "bob@example.com", "applied"),
          use("2026-12-10", "bob@example.com", "applied")]), about(0, "bob@example.com", "Bob's"));
      report(store, "w2", [
        ...facts("blueprintUsed", [use("2026-12-11", "cy@example.com", "added"),
          // Before the window.
          use("2026-12-01", "cy@example.com", "added")]),
        { type: "published", day: "2026-12-12", blueprintId: "quiet", title: "Quiet",
          author: { id: "ada@example.com", name: "Ada" } },
      ]);
      let missing = "";
      try {
        store.blueprint(9, 7, NOW);
      } catch (error) {
        missing = String(error);
      }
      return { detail: store.blueprint(1, 7, NOW, new Map([["bob@example.com", "Bob"]])),
        unused: store.blueprint(2, 7, NOW), missing };
    });
    let bob = { id: "bob@example.com", name: "Bob" };
    let cy = { id: "cy@example.com", name: "cy@example.com" };
    expect(read.detail.blueprint).toMatchObject(
        { ref: 1, title: "Tracker", instantiations: { value: 4, previous: 1 }, adopters: 2 });
    expect(read.detail.adopters).toEqual([
      { person: bob, copies: 3, lastCopied: "2026-12-10" },
      { person: cy, copies: 1, lastCopied: "2026-12-11" },
    ]);
    // Cy's workspace never said what it is.
    expect(read.detail.copies).toEqual([
      { day: "2026-12-11", person: cy, kind: "added", count: 1 },
      { day: "2026-12-10", person: bob, kind: "applied", count: 2, workspaceTitle: "Bob's",
        owner: bob },
      { day: "2026-12-08", person: bob, kind: "workspace", count: 1, workspaceTitle: "Bob's",
        owner: bob },
    ]);
    expect(read.detail.byDay).toEqual([0, 0, 1, 0, 2, 1, 0]);
    expect(JSON.stringify(read.detail)).not.toContain('"b"');
    expect(read.unused.blueprint).toMatchObject(
        { ref: 2, title: "Quiet", instantiations: { value: 0, previous: 0 }, adopters: 0 });
    expect(read.unused.blueprint).not.toHaveProperty("lastUsed");
    expect(read.unused.copies).toEqual([]);
    expect(read.missing).toContain("No blueprint has that ref.");
  });

  it("applies a workspace's batch once, however often and in whatever order it comes",
      async () => {
    let spends = await withStore(store => {
      let message: UsageMessage = { workspaceId: "w1", sequence: 1, type: "events",
        events: [row("2026-12-12", "ada@example.com", { cost: 1 })] };
      let spends: number[] = [];
      let record = (more: { workspaceId?: string; sequence?: number }) => {
        store.record({ ...message, ...more });
        spends.push(store.overview(7, NOW, NO_DIRECTORY).spend.total.value);
      };
      for (let sequence of [2, 1, 2, 1, 3, 3, 60, 5, 4, 5, 60, 6]) record({ sequence });
      // Numbered apart for each workspace, and unnumbered (the demo's) always applied.
      record({ workspaceId: "w2" });
      record({ sequence: undefined });
      return spends;
    });
    expect(spends).toEqual([1, 2, 2, 2, 3, 3, 4, 5, 6, 6, 6, 7, 8, 9]);
  });

  it("keeps the latest snapshot of a workspace whatever order snapshots come in", async () => {
    let titles = await withStore(store => {
      let describe = (sequence: number, title: string) => store.record({ workspaceId: "w1",
        sequence, type: "about", about: about(1, "ada@example.com", title) });
      let title = () => store.gadgets({ days: 7, sort: "created", direction: "desc", query: "",
        offset: 0, limit: 10 }, NOW).gadgets[0].workspaceTitle;
      describe(3, "Third");
      describe(2, "Second");
      let kept = title();
      describe(4, "Fourth");
      return [kept, title()];
    });
    expect(titles).toEqual(["Third", "Fourth"]);
  });

  it("refuses tables a newer build wrote, leaving them as they are", async () => {
    let { error, schema, spend } = await runInDurableObject(
        env.TEST_USAGE.getByName(crypto.randomUUID()), (_instance, state) => {
      let sql = state.storage.sql;
      report(new UsageStore(sql), "w1", [row("2026-12-12", "ada@example.com", { cost: 2 })]);
      sql.exec("UPDATE usage_meta SET value = '99' WHERE key = 'schema'");
      sql.exec("CREATE TABLE later (x INTEGER)");
      let refused = "";
      try {
        refused = String(new UsageStore(sql));
      } catch (thrown) {
        refused = String(thrown);
      }
      return {
        error: refused,
        schema: sql.exec<{ value: string }>(
          "SELECT value FROM usage_meta WHERE key = 'schema'").one().value,
        spend: sql.exec<{ spend: number }>("SELECT sum(spend) AS spend FROM user_daily").one()
          .spend + sql.exec("SELECT * FROM later").toArray().length,
      };
    });
    expect(error).toMatch(/version 99 are newer/);
    expect(schema).toBe("99");
    expect(spend).toBe(2);
  });

  it("keeps what the windows before counted while a workspace says nothing new of itself",
      async () => {
    let kept = await withStore(store => {
      let sql = (store as unknown as { sql: SqlStorage }).sql;
      let memo = () => sql.exec("SELECT key FROM window_memo").toArray().length;
      let kept: number[] = [];
      report(store, "w1", [], about(1));
      store.overview(7, NOW, NO_DIRECTORY);
      kept.push(memo());
      // The same, or retitled or shared anew: the windows before count none of that.
      report(store, "w1", [], about(1));
      report(store, "w1", [], { ...about(1), title: "Renamed" });
      kept.push(memo());
      // A gadget more, listed now: its opens count.
      report(store, "w1", [], about(2));
      kept.push(memo());
      store.overview(7, NOW, NO_DIRECTORY);
      // Another owner.
      report(store, "w1", [], about(2, "bob@example.com"));
      kept.push(memo());
      return kept;
    });
    expect(kept).toEqual([1, 1, 0, 0]);
  });

  it("reads one person's usage: days, spend by source, model and workspace, and calls by vendor",
      async () => {
    let detail = await withStore(store => {
      store.recordActive("ada@example.com", "2026-12-10");
      report(store, "w1", [
        row("2026-12-11", "ada@example.com", { turns: 1, cost: 2 }),
        row("2026-12-12", "ada@example.com", { purpose: "automation", cost: 1, model: "gpt-5.2" }),
        // Before the window, and someone else's.
        row("2026-11-20", "ada@example.com", { cost: 50 }),
        row("2026-12-12", "bob@example.com", { cost: 7 }),
        ...facts("connectionCall", [
          { day: "2026-12-12", vendor: "github", source: "automation", userId: "ada@example.com",
            kind: "action", action: "Comment", calls: 2 },
          { day: "2026-12-12", vendor: "github", source: "gadget", userId: "ada@example.com",
            kind: "read", calls: 3 },
          { day: "2026-12-11", vendor: "google", source: "chat", userId: "ada@example.com",
            kind: "read", calls: 1 },
        ]),
      ], about(2, "bob@example.com", "Bob's"));
      report(store, "w2", [row("2026-12-12", "ada@example.com", { cost: 0.5 })],
          about(0, "ada@example.com", "Mine"));
      return store.person({ id: "ada@example.com", name: "Ada" }, 7, NOW, true,
          new Map([["bob@example.com", "Bob"]]));
    });
    expect(detail.person).toMatchObject(
        { id: "ada@example.com", isAdmin: true, activeDays: 2, spend: 3.5, workspaces: 2 });
    expect(detail).toMatchObject({ days: 7, from: "2026-12-06", to: "2026-12-12" });
    expect(detail.byDay.slice(-3)).toEqual([
      { day: "2026-12-10", active: true, spend: 0 },
      { day: "2026-12-11", active: true, spend: 2 },
      // Charged for an automation, but no session, turn, opening or build: not active.
      { day: "2026-12-12", active: false, spend: 1.5 },
    ]);
    expect(detail.spendBySource).toEqual([
      { purpose: "chat", cost: 2.5 }, { purpose: "agent", cost: 0 },
      { purpose: "automation", cost: 1 }, { purpose: "gadget", cost: 0 },
      { purpose: "housekeeping", cost: 0 },
    ]);
    expect(detail.spendByModel).toEqual([
      { model: "claude-sonnet-5-5", cost: 2.5, calls: 2 }, { model: "gpt-5.2", cost: 1, calls: 1 },
    ]);
    expect(detail.connections).toEqual([
      { vendorId: "github", reads: 3, actions: 2 }, { vendorId: "google", reads: 1, actions: 0 },
    ]);
    expect(detail.workspaces).toEqual([
      { ref: 1, title: "Bob's", owner: { id: "bob@example.com", name: "Bob" }, cost: 3,
        gadgets: 2 },
      { ref: 2, title: "Mine", owner: { id: "ada@example.com", name: "ada@example.com" }, cost: 0.5,
        gadgets: 0 },
    ]);
    // Someone the store has never seen: their row, and zeros.
    let none = await withStore(store =>
      store.person({ id: "new@example.com", name: "New" }, 7, NOW, false));
    expect(none.person).toMatchObject({ activeDays: 0, tier: "inactive", spend: 0 });
    expect(none.byDay).toHaveLength(7);
    expect(none.connections).toEqual([]);
  });

  it("makes tables from before they had a version anew", async () => {
    let overview = await withStore(store => {
      store.recordActive("ada@example.com", "2026-12-12");
      let sql = (store as unknown as { sql: SqlStorage }).sql;
      sql.exec("DELETE FROM usage_meta WHERE key = 'schema'");
      return new UsageStore(sql).overview(7, NOW, NO_DIRECTORY);
    });
    expect(overview.people.active.value).toBe(0);
  });
});

describe("UsageDurableObject", () => {
  it("answers the AdminApi queries from its clock and the directory's people", async () => {
    let usage = env.TEST_USAGE.getByName("");
    let directory = env.TEST_USER_DIRECTORY.getByName("");
    let today = new Date().toISOString().slice(0, 10);
    await directory.syncUser({ id: "ada@example.com", name: "Ada" }, 0, { lastLogin: new Date() });
    await usage.recordActive("ada@example.com", today);
    await usage.record({ workspaceId: "w1", type: "events", events: [
      row(today, "ada@example.com", { turns: 1, cost: 2 }),
    ] });
    let overview = await usage.overview(30);
    expect(overview.days).toBe(30);
    expect(overview.byDay).toHaveLength(30);
    expect(overview.people).toMatchObject({ total: 1, active: { value: 1 } });
    expect(overview.spend.total.value).toBe(2);
    let page = await usage.people(
        { days: 30, sort: "name", direction: "asc", query: "ada", offset: 0, limit: 50 });
    expect(page).toMatchObject({ total: 1, people: [{ id: "ada@example.com", spend: 2 }] });
    expect(await usage.blueprints(30)).toEqual([]);
    expect(await usage.connections(30)).toEqual([]);
    expect(await usage.person("ada@example.com", 30)).toMatchObject(
        { person: { id: "ada@example.com", activeDays: 1, spend: 2 }, days: 30 });
    let unknown = await usage.person("nobody@example.com", 30).then(() => "", String);
    expect(unknown).toContain("No account has that id.");

    // An answer is kept for a minute: usage recorded meanwhile shows after that.
    await usage.record({ workspaceId: "w1", type: "events",
      events: [row(today, "ada@example.com", { cost: 1 })] });
    expect((await usage.overview(30)).spend.total.value).toBe(2);
    expect((await usage.overview(31)).spend.total.value).toBe(3);
    let caught: unknown;
    try {
      await usage.people(
          { days: 30, sort: "name", direction: "asc", query: "a\nb", offset: 0, limit: 50 });
    } catch (error) {
      caught = error;
    }
    expect(String(caught)).toContain("line breaks");
  });
});

describe("UsageRecorder", () => {
  function recorder(send: UsageSink,
                    about = async () => ({ title: "W", owner: "ada", gadgets: [] as never[] })) {
    let stored: PendingUsage | undefined;
    let pendings = 0;
    let instance = new UsageRecorder("w1", send,
        { get: () => stored && structuredClone(stored), put: pending => { stored = pending; } },
        () => { pendings++; }, about);
    return { instance, stored: () => stored, pendings: () => pendings,
      store: (pending: unknown) => { stored = pending as PendingUsage; } };
  }
  let usage = { input: 10, output: 2, cacheRead: 5, cacheWrite: 0, totalTokens: 17,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } };
  let charge = (instance: UsageRecorder, cost = 1) => instance.record(
      modelUse({ userId: "ada", model: "m", purpose: "chat" }, { calls: 1, cost }));
  let events = (message: UsageMessage) => message.type === "events" ? message.events : [];

  it("stores what it gathers coalesced, and sends it as numbered messages once due", async () => {
    let sent: UsageMessage[] = [];
    let { instance, stored, pendings } = recorder(async message => { sent.push(message); });
    let ada = { userId: "ada", model: "m", purpose: "chat" } as const;
    instance.record(modelUse(ada, { turns: 1 }));
    // A request AI Gateway prices, at its estimate and then corrected, and one it doesn't log.
    let add = (use: ModelUse) => instance.record(modelUse(ada, use));
    let gateway = { WORKERS_AI: { gateway: () => ({ getLog: async () => ({ cost: 0.75 }) }) } };
    await accountRequest(gateway as unknown as Cloudflare.Env,
        { usage, aiGatewayLogId: "log", aiGatewayLogRoute: { gateway: "g" } }, add);
    await accountRequest(env, { usage }, add);
    instance.record({ type: "opened" });
    instance.record({ type: "opened" });
    instance.record({ type: "gadgetCreated", userId: "ada", count: 1, gadgetId: "1" });
    instance.record({ type: "gadgetCreated", userId: "ada", count: 1, gadgetId: "2" });
    instance.record({ type: "gadgetOpened", gadgetId: "1", userId: "bob", other: true });
    instance.record({ type: "gadgetOpened", gadgetId: "1", userId: "bob", other: true });
    for (let kind of ["read", "read", "action"] as const) {
      instance.record({ type: "connectionCall", vendor: "github", source: "chat", userId: "ada",
        kind, resource: "issue", calls: 1 });
    }
    expect(pendings()).toBe(1);
    let { gathered } = stored()!;
    expect(instance.dueAt()).toBe(gathered!.since + USAGE_FLUSH_DELAY_MS);
    let models = gathered!.events.filter(event => event.type === "model");
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject(
        { turns: 1, calls: 2, input: 20, cacheRead: 10, cost: 1.25, confirmedCost: 0.75 });

    await instance.flush(true);
    expect(sent).toEqual([]);
    await instance.flush();
    // The facts, then what the workspace is.
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ workspaceId: "w1", sequence: 1, type: "events" });
    expect(events(sent[0]).map(event => event.type)).toEqual(["model", "opened", "gadgetCreated",
      "gadgetCreated", "gadgetOpened", "connectionCall", "connectionCall"]);
    expect(events(sent[0]).slice(2)).toMatchObject([
      // Each gadget made apart, its maker named.
      { userId: "ada", count: 1, gadgetId: "1" }, { userId: "ada", count: 1, gadgetId: "2" },
      { gadgetId: "1", userId: "bob", other: true },
      { vendor: "github", kind: "read", calls: 2 }, { vendor: "github", kind: "action", calls: 1 },
    ]);
    expect(sent[1]).toMatchObject(
        { workspaceId: "w1", sequence: 2, type: "about", about: { title: "W", owner: "ada" } });
    expect(stored()).toEqual({ sequence: 2, described: JSON.stringify({ title: "W", owner: "ada",
      gadgets: [] }) });
    expect(instance.dueAt()).toBeUndefined();

    // What the workspace is goes again only once it changes.
    charge(instance);
    await instance.flush();
    instance.record({ type: "aboutChanged" });
    await instance.flush();
    expect(sent.map(message => [message.sequence, message.type])).toEqual(
        [[1, "events"], [2, "about"], [3, "events"]]);
  });

  it("sends a message again, unchanged and with its number, until it is taken", async () => {
    let fail = true;
    let sent: UsageMessage[] = [];
    let { instance, stored, pendings } = recorder(async message => {
      sent.push(structuredClone(message));
      // Gathered while the send is in flight.
      charge(instance);
      if (fail) throw new Error("unreachable");
    });
    charge(instance);
    await instance.flush();
    let { sending, gathered } = stored()!;
    expect(sending!.message).toEqual(sent[0]);
    expect(events(sent[0])).toMatchObject([{ calls: 1 }]);
    expect(gathered!.events).toMatchObject([{ calls: 1 }]);
    expect(instance.dueAt()).toBe(sending!.sentAt + USAGE_FLUSH_DELAY_MS);
    expect(pendings()).toBe(2);
    // Not due again yet.
    await instance.flush(true);
    expect(sent).toHaveLength(1);
    fail = false;
    await instance.flush();
    // The same message, then what was gathered meanwhile, and what that send gathered waits.
    expect(sent[1]).toEqual(sent[0]);
    expect(events(sent[2])).toMatchObject([{ calls: 2 }]);
    expect(sent.map(message => message.sequence)).toEqual([1, 1, 2]);
    expect(stored()!.sending).toBeUndefined();
    expect(stored()!.gathered!.events).toMatchObject([{ calls: 1 }]);
  });

  it("sends an untaken message from its storage after the workspace is evicted", async () => {
    let sent: UsageMessage[] = [];
    let first = recorder(async () => await new Promise<void>(() => {}));
    charge(first.instance);
    void first.instance.flush();
    await new Promise(resolve => setTimeout(resolve, 0));
    let { sending } = first.stored()!;
    expect(sending!.message.sequence).toBe(1);
    // Evicted mid-send: a new instance over the same storage.
    let second = recorder(async message => { sent.push(message); });
    second.store(first.stored());
    await second.instance.flush(true);
    expect(sent).toEqual([]);
    await second.instance.flush();
    expect(sent[0]).toEqual(sending!.message);
  });

  it("goes on from a record from before messages, losing what it gathered", async () => {
    let sent: UsageMessage[] = [];
    let { instance, store } = recorder(async message => { sent.push(message); });
    store({ sequence: 4, gathered: { since: 0, batch: { opened: ["2026-12-01"] } } });
    expect(instance.dueAt()).toBeUndefined();
    charge(instance);
    await instance.flush();
    expect(sent.map(message => [message.sequence, message.type])).toEqual(
        [[5, "events"], [6, "about"]]);
  });

  it("reports a deleted workspace with no gadgets, after its last facts, and keeps it until taken",
      async () => {
    let fail = true;
    let sent: UsageMessage[] = [];
    let { instance, stored } = recorder(async message => {
      sent.push(message);
      if (fail && message.type === "about") throw new Error("unreachable");
    }, async () => ({ title: "W", gadgets: [{ gadgetId: "1", title: "G", created: "2026-12-01" }] }));
    instance.record({ type: "gadgetCreated", userId: "ada", count: 1, gadgetId: "1" });
    await instance.deleted();
    expect(sent).toMatchObject([{ sequence: 1, type: "events", events: [{ count: 1 }] },
      { sequence: 2, type: "about", about: { gadgets: [], deleted: true } }]);
    expect(instance.reportingDeletion()).toBe(true);
    expect(instance.dueAt()).toBeDefined();
    fail = false;
    await instance.flush();
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual(sent[1]);
    expect(instance.dueAt()).toBeUndefined();
    expect(instance.reportingDeletion()).toBe(false);
    expect(stored()!.deleted).toBe("reported");
  });
});
