import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { AdminUsagePeopleSort } from "@gadgets/workshop-shared/api";
import type { UserDirectoryDurableObject } from "../src/user-directory.js";
import type { UsageDurableObject } from "../src/usage.js";
import {
  UsageStore, usageWindow, type DirectoryCounts, type DirectoryPerson, type UsageBatch,
  type UsageRow,
} from "../src/usage-store.js";
import { USAGE_FLUSH_DELAY_MS, UsageRecorder, type PendingUsage } from "../src/usage-recorder.js";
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
  users: 0, usersCreated: { value: 0, previous: 0 }, workspaces: 0,
  workspacesCreated: { value: 0, previous: 0 },
};

// Runs `body` with a fresh store of its own.
function withStore<T>(body: (store: UsageStore) => T): Promise<T> {
  return runInDurableObject(env.TEST_USAGE.getByName(crypto.randomUUID()),
      (_instance, state) => body(new UsageStore(state.storage.sql)));
}

function row(day: string, userId: string, fields: Partial<UsageRow> = {}): UsageRow {
  return {
    day, userId, model: "claude-sonnet-5-5", purpose: "chat", calls: 1, turns: 0, input: 100,
    output: 10, cacheRead: 0, cacheWrite: 0, cost: 0, confirmedCost: 0, ...fields,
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
      store.record({ workspaceId: "w1", opened: ["2026-12-04", "2026-12-12"] });
      return store.overview(7, NOW, {
        users: 2, usersCreated: { value: 1, previous: 1 }, workspaces: 2,
        workspacesCreated: { value: 1, previous: 1 },
      });
    });
    expect(overview.people).toEqual({
      total: 2, active: { value: 2, previous: 1 }, builders: { value: 0, previous: 0 },
      created: { value: 1, previous: 1 },
    });
    expect(overview.workspaces).toEqual({
      total: 2, active: { value: 1, previous: 1 }, created: { value: 1, previous: 1 },
    });
    expect(overview.trackingSince).toBe("2026-12-03");
    expect(overview.byDay.map(day => day.active)).toEqual([0, 0, 0, 0, 1, 1, 0]);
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

  it("rolls usage up on write and reports spend by model, purpose and day", async () => {
    let overview = await withStore(store => {
      store.record({ workspaceId: "w1", usage: [
        row("2026-12-12", "ada@example.com", { turns: 1, calls: 0, input: 0, output: 0 }),
        row("2026-12-12", "ada@example.com", { cost: 1.5, confirmedCost: 1.5, cacheRead: 900 }),
      ] });
      // A second batch for the same key adds to it.
      store.record({ workspaceId: "w1", usage: [
        row("2026-12-12", "ada@example.com", { cost: 0.5 }),
        row("2026-12-11", "grace@example.com", { purpose: "automation", turns: 1, cost: 2 }),
        row("2026-12-01", "ada@example.com", { model: "gpt-5.2", cost: 4 }),
        row("2026-11-20", "ada@example.com", { purpose: "housekeeping", cost: 0.25 }),
      ] });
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
      { purpose: "chat", cost: 2 }, { purpose: "automation", cost: 2 },
      { purpose: "gadget", cost: 0 }, { purpose: "housekeeping", cost: 0 },
    ]);
    // Only a chat turn makes a builder.
    expect(overview.people.builders).toEqual({ value: 1, previous: 0 });
    expect(overview.byDay.slice(-2)).toEqual([
      { day: "2026-12-11", active: 0, builders: 0, gadgetUsers: 0, spend: 2, connectionCalls: 0 },
      { day: "2026-12-12", active: 0, builders: 1, gadgetUsers: 0, spend: 2, connectionCalls: 0 },
    ]);
  });

  it("lists the most spent-on models and sums the rest as other", async () => {
    let { byModel } = (await withStore(store => {
      store.record({ workspaceId: "w1", usage: Array.from({ length: 10 }, (_, i) =>
        row("2026-12-12", "ada@example.com", { model: `model-${i}`, cost: 10 - i })) });
      return store.overview(7, NOW, NO_DIRECTORY);
    })).spend;
    expect(byModel.map(model => model.model)).toEqual(
        ["model-0", "model-1", "model-2", "model-3", "model-4", "model-5", "model-6", "other"]);
    expect(byModel[7]).toMatchObject({ cost: 3 + 2 + 1, calls: 3 });
  });

  it("counts gadgets made, held, opened and opened by others", async () => {
    let overview = await withStore(store => {
      store.record({ workspaceId: "w1", gadgetCount: 3, gadgetsCreated: [
        { day: "2026-12-12", userId: "ada@example.com", count: 2 },
        { day: "2026-12-01", userId: "ada@example.com", count: 1 },
      ], gadgetOpens: [
        { day: "2026-12-11", gadgetId: "1", userId: "ada@example.com", other: false },
        { day: "2026-12-12", gadgetId: "1", userId: "bob@example.com", other: true },
        { day: "2026-12-01", gadgetId: "2", userId: "ada@example.com", other: false },
      ] });
      // A gadget opened twice in a day by the same person counts once.
      store.record({ workspaceId: "w2", gadgetCount: 1, gadgetOpens: [
        { day: "2026-12-12", gadgetId: "1", userId: "ada@example.com", other: false },
        { day: "2026-12-12", gadgetId: "1", userId: "ada@example.com", other: false },
      ] });
      // A later count replaces the earlier one.
      store.record({ workspaceId: "w2", gadgetCount: 2, gadgetsCreated: [
        { day: "2026-12-12", userId: "ada@example.com", count: 1 }] });
      return store.overview(7, NOW, NO_DIRECTORY);
    });
    expect(overview.gadgets).toEqual({
      total: 5, created: { value: 3, previous: 1 }, used: { value: 2, previous: 1 },
      usedByOthers: { value: 1, previous: 0 }, users: { value: 2, previous: 1 },
    });
    expect(overview.byDay.slice(-2).map(day => day.gadgetUsers)).toEqual([1, 2]);
  });

  it("pages the directory's people, the window's active ones first, by any sort", async () => {
    let people: DirectoryPerson[] = [
      { id: "cy@example.com", name: "Cy" },
      { id: "bob@example.com", name: "bob", lastLogin: Date.UTC(2026, 11, 7, 9) },
      { id: "ada@example.com", name: "Ada", lastLogin: Date.UTC(2026, 11, 12, 9) },
      // Active long ago: listed with the inactive.
      { id: "dee@example.com", name: "Dee", lastLogin: Date.UTC(2026, 10, 1, 9) },
    ];
    let page = (sort: AdminUsagePeopleSort, offset = 0, limit = 10, listed = people) =>
      withStore(store => {
        store.recordActive("ada@example.com", "2026-12-11");
        store.recordActive("ada@example.com", "2026-12-12");
        store.recordActive("bob@example.com", "2026-12-07");
        store.recordActive("dee@example.com", "2026-11-01");
        store.record({ workspaceId: "w1", usage: [
          row("2026-12-12", "bob@example.com", { turns: 2, cost: 3, model: "gpt-5.2" }),
          row("2026-12-11", "bob@example.com", { cost: 1 }),
          row("2026-12-10", "ada@example.com", { turns: 1, cost: 1 }),
          // Before the window: no part of it.
          row("2026-11-01", "ada@example.com", { cost: 100 }),
        ], gadgetsCreated: [{ day: "2026-12-10", userId: "ada@example.com", count: 2 }],
        gadgetOpens: [
          { day: "2026-12-10", gadgetId: "1", userId: "ada@example.com", other: false },
          { day: "2026-12-11", gadgetId: "2", userId: "ada@example.com", other: false },
          { day: "2026-12-11", gadgetId: "1", userId: "bob@example.com", other: true },
        ] });
        store.record({ workspaceId: "w2", usage: [
          row("2026-12-12", "bob@example.com", { turns: 1, cost: 0.5, purpose: "automation" }),
        ] });
        return store.people({ days: 7, sort, offset, limit }, NOW, listed);
      });

    expect(await page("spend", 0, 2)).toEqual({ total: 4, next: 2, people: [
      // Workspaces count any spend charged to them (w2's is an automation); turns, chat turns.
      { id: "bob@example.com", name: "bob", lastActive: Date.UTC(2026, 11, 7, 9), activeDays: 1,
        workspaces: 2, turns: 2, spend: 4.5, topModel: "gpt-5.2", gadgetsBuilt: 0,
        gadgetsUsed: 1 },
      { id: "ada@example.com", name: "Ada", lastActive: Date.UTC(2026, 11, 12, 9),
        activeDays: 2, workspaces: 1, turns: 1, spend: 1, topModel: "claude-sonnet-5-5",
        gadgetsBuilt: 2, gadgetsUsed: 2 },
    ] });
    expect(await page("spend", 2, 2)).toEqual({ total: 4, people: [
      { id: "cy@example.com", name: "Cy", activeDays: 0, workspaces: 0, turns: 0, spend: 0,
        gadgetsBuilt: 0, gadgetsUsed: 0 },
      { id: "dee@example.com", name: "Dee", lastActive: Date.UTC(2026, 10, 1, 9), activeDays: 0,
        workspaces: 0, turns: 0, spend: 0, gadgetsBuilt: 0, gadgetsUsed: 0 },
    ] });
    let ids = async (sort: AdminUsagePeopleSort, listed = people) =>
      (await page(sort, 0, 10, listed)).people.map(person => person.id.split("@")[0]);
    expect(await ids("activeDays")).toEqual(["ada", "bob", "cy", "dee"]);
    expect(await ids("lastActive")).toEqual(["ada", "bob", "dee", "cy"]);
    expect(await ids("name")).toEqual(["ada", "bob", "cy", "dee"]);
    expect(await ids("turns")).toEqual(["bob", "ada", "cy", "dee"]);
    expect(await ids("workspaces")).toEqual(["bob", "ada", "cy", "dee"]);
    expect(await ids("gadgetsBuilt")).toEqual(["ada", "bob", "cy", "dee"]);
    expect(await ids("gadgetsUsed")).toEqual(["ada", "bob", "cy", "dee"]);
    // Only those the directory lists, as for a query.
    expect(await ids("name", [people[1]])).toEqual(["bob"]);
  });

  it("names blueprints by ref, and estimates build cost, adapting cost and what reuse saved",
      async () => {
    let { blueprints, overview } = await withStore(store => {
      // Making the blueprint cost 10 dollars, all before it was published.
      store.record({ workspaceId: "source", usage: [
        row("2026-12-01", "ada@example.com", { cost: 10 }),
      ], published: [{ blueprintId: "secret-id", title: "Expense Tracker",
        author: { id: "ada@example.com", name: "Ada" }, workspaceCreated: "2026-12-01" }] });
      // Later spend there is not part of it.
      store.record({ workspaceId: "source", usage: [
        row("2026-12-12", "ada@example.com", { cost: 5 }),
      ] });
      // Two new workspaces from it in the window, adapting for 2 and 14 dollars, and one before.
      let use = (workspaceId: string, day: string, userId: string) => store.record({
        workspaceId, blueprintUses: [
          { blueprintId: "secret-id", title: "Old title", day, userId, kind: "workspace" }],
      });
      use("w1", "2026-12-08", "bob@example.com");
      store.record({ workspaceId: "w1", usage: [
        row("2026-12-07", "bob@example.com", { cost: 50 }),  // before it was made: not adapting
        row("2026-12-08", "bob@example.com", { cost: 2 }),
      ] });
      use("w2", "2026-12-10", "cy@example.com");
      store.record({ workspaceId: "w2", usage: [row("2026-12-11", "cy@example.com", { cost: 14 })] });
      use("w3", "2026-12-01", "cy@example.com");
      // A blueprint published elsewhere, used once by an agent.
      store.record({ workspaceId: "w4", blueprintUses: [{ blueprintId: "other-id",
        title: "Standup Notes", day: "2026-12-12", userId: "bob@example.com", kind: "added",
        author: { id: "dee@example.com", name: "Dee" } }] });
      return {
        blueprints: store.blueprints(7, NOW), overview: store.overview(7, NOW, NO_DIRECTORY),
      };
    });
    expect(blueprints).toEqual([
      { ref: 1, title: "Expense Tracker", author: { id: "ada@example.com", name: "Ada" },
        bundled: false, instantiations: { value: 2, previous: 1 }, adopters: 2, buildCost: 10,
        adaptCost: 8, saved: 8, lastUsed: "2026-12-10", byDay: [0, 0, 1, 0, 1, 0, 0] },
      { ref: 2, title: "Standup Notes", author: { id: "dee@example.com", name: "Dee" },
        bundled: false, instantiations: { value: 1, previous: 0 }, adopters: 1, adaptCost: 0,
        lastUsed: "2026-12-12", byDay: [0, 0, 0, 0, 0, 0, 1] },
    ]);
    expect(JSON.stringify(blueprints)).not.toContain("-id");
    expect(overview.blueprints).toEqual({ instantiations: { value: 3, previous: 1 }, saved: 8 });
  });

  it("leaves out the build cost of a blueprint from a workspace older than the records", async () => {
    let [blueprint] = await withStore(store => {
      store.recordActive("ada@example.com", "2026-12-11");
      store.record({ workspaceId: "old",
        blueprintUses: [{ blueprintId: "b", title: "B", day: "2026-12-12",
          userId: "ada@example.com", kind: "applied" }],
        published: [{ blueprintId: "b", title: "B", author: { id: "ada@example.com", name: "Ada" },
          workspaceCreated: "2026-11-12" }],
      });
      return store.blueprints(7, NOW);
    });
    expect(blueprint.buildCost).toBeUndefined();
    expect(blueprint.saved).toBeUndefined();
  });

  it("counts connection calls by vendor, source, resource type and action kind", async () => {
    let connections = await withStore(store => {
      let call = (day: string, vendor: string, fields: object = {}) => ({
        day, vendor, source: "chat" as const, userId: "ada@example.com", resource: "issue",
        calls: 1, ...fields,
      });
      store.record({ workspaceId: "w1", connectionCalls: [
        call("2026-12-12", "github", { calls: 3 }),
        call("2026-12-12", "github", { action: "Create issue", source: "automation" }),
        call("2026-12-11", "github", { resource: "repository", source: "gadget", calls: 2 }),
        call("2026-12-01", "github", { calls: 4 }),
        call("2026-12-12", "websearch", { resource: "search", userId: "bob@example.com" }),
      ] });
      store.record({ workspaceId: "w2", connectionCalls: [
        call("2026-12-10", "github", { userId: "bob@example.com", source: "agent" }),
      ] });
      return store.connections(7, NOW);
    });
    expect(connections).toEqual([
      { vendorId: "github", calls: { value: 7, previous: 4 },
        bySource: [{ source: "chat", calls: 3 }, { source: "agent", calls: 1 },
          { source: "automation", calls: 1 }, { source: "gadget", calls: 2 }],
        people: 2, workspaces: 2,
        topResourceTypes: [{ name: "issue", calls: 5 }, { name: "repository", calls: 2 }],
        topActions: [{ name: "Create issue", calls: 1 }], byDay: [0, 0, 0, 0, 1, 2, 4] },
      { vendorId: "websearch", calls: { value: 1, previous: 0 },
        bySource: [{ source: "chat", calls: 1 }, { source: "agent", calls: 0 },
          { source: "automation", calls: 0 }, { source: "gadget", calls: 0 }],
        people: 1, workspaces: 1, topResourceTypes: [{ name: "search", calls: 1 }],
        topActions: [], byDay: [0, 0, 0, 0, 0, 0, 1] },
    ]);
  });

  it("folds months past the daily rows into monthly ones, and reads both as one", async () => {
    // The 15th of each of the 12 months to 12 December 2026, for two people.
    let history: UsageBatch[] = Array.from({ length: 12 }, (_, i) => {
      let day = new Date(Date.UTC(2025, 11 + i, 15)).toISOString().slice(0, 10);
      return { workspaceId: `w${i % 2}`, opened: [day], usage: [
        row(day, "ada@example.com", { turns: 2, cost: 1, model: i < 6 ? "gpt-5.2" : "m" }),
        row(day, "bob@example.com", { cost: 0.5, purpose: "gadget" }),
      ], gadgetsCreated: [{ day, userId: "ada@example.com", count: 1 }],
      gadgetOpens: [{ day, gadgetId: "1", userId: "bob@example.com", other: true }],
      connectionCalls: [{ day, vendor: "github", source: "chat", userId: "ada@example.com",
        resource: "issue", calls: 2 }] };
    });
    let people: DirectoryPerson[] = [
      { id: "ada@example.com", name: "Ada" }, { id: "bob@example.com", name: "Bob" },
    ];
    let reads = (store: UsageStore) => [7, 30, 90, 180, 365].map(days => ({
      overview: store.overview(days, NOW, NO_DIRECTORY),
      people: store.people({ days, sort: "gadgetsUsed", offset: 0, limit: 10 }, NOW, people),
      blueprints: store.blueprints(days, NOW),
      connections: store.connections(days, NOW),
    }));
    let { before, after, folded, again } = await withStore(store => {
      for (let batch of history) {
        store.recordActive("ada@example.com", batch.usage![0].day);
        store.record(batch);
      }
      store.record({ workspaceId: "w0", blueprintUses: [{ blueprintId: "b", title: "B",
        day: "2025-12-15", userId: "bob@example.com", kind: "workspace" }] });
      let before = reads(store);
      let folded = 0;
      while (store.fold(NOW)) folded++;
      return { before, after: reads(store), folded, again: store.fold(NOW) };
    });
    // December 2025 to May 2026 end more than 184 days before 12 December 2026.
    expect(folded).toBe(6);
    expect(again).toBe(false);
    // Folding changes nothing a window reads: each folded month's day falls where its 15th does.
    expect(after).toEqual(before);
    expect(after[4].overview.spend.total.value).toBe(12 * 1.5);
    expect(after[4].overview.gadgets.used.value).toBe(2);
    expect(after[4].people.people.find(person => person.id === "ada@example.com")).toMatchObject(
        { activeDays: 12, turns: 24, spend: 12, workspaces: 2, gadgetsBuilt: 12 });
    expect(after[4].connections[0].calls.value).toBe(24);
  });
});

describe("UsageDurableObject", () => {
  it("answers the AdminApi queries from its clock and the directory's people", async () => {
    let usage = env.TEST_USAGE.getByName("");
    let directory = env.TEST_USER_DIRECTORY.getByName("");
    let today = new Date().toISOString().slice(0, 10);
    await directory.syncUser({ id: "ada@example.com", name: "Ada" }, 0, { lastLogin: new Date() });
    await usage.recordActive("ada@example.com", today);
    await usage.record({ workspaceId: "w1", usage: [
      row(today, "ada@example.com", { turns: 1, cost: 2 }),
    ] });
    let overview = await usage.overview(30);
    expect(overview.days).toBe(30);
    expect(overview.byDay).toHaveLength(30);
    expect(overview.people).toMatchObject({ total: 1, active: { value: 1 } });
    expect(overview.spend.total.value).toBe(2);
    let page = await usage.people({ days: 30, sort: "name", query: "ada", offset: 0, limit: 50 });
    expect(page).toMatchObject({ total: 1, people: [{ id: "ada@example.com", spend: 2 }] });
    expect(await usage.blueprints(30)).toEqual([]);
    expect(await usage.connections(30)).toEqual([]);

    // An answer is kept for a minute: usage recorded meanwhile shows after that.
    await usage.record({ workspaceId: "w1", usage: [row(today, "ada@example.com", { cost: 1 })] });
    expect((await usage.overview(30)).spend.total.value).toBe(2);
    expect((await usage.overview(31)).spend.total.value).toBe(3);
    let caught: unknown;
    try {
      await usage.people({ days: 30, sort: "name", query: "a\nb", offset: 0, limit: 50 });
    } catch (error) {
      caught = error;
    }
    expect(String(caught)).toContain("line breaks");
  });
});

describe("UsageRecorder", () => {
  function recorder(send: (batch: UsageBatch) => Promise<void>) {
    let stored: PendingUsage | undefined;
    let pendings = 0;
    let instance = new UsageRecorder("w1", send,
        { get: () => stored && structuredClone(stored), put: pending => { stored = pending; } },
        () => { pendings++; }, () => 4);
    return { instance, stored: () => stored, pendings: () => pendings };
  }
  let usage = { input: 10, output: 2, cacheRead: 5, cacheWrite: 0, totalTokens: 17,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } };

  it("stores what it gathers coalesced, and sends it as one batch once due", async () => {
    let sent: UsageBatch[] = [];
    let { instance, stored, pendings } = recorder(async batch => { sent.push(batch); });
    instance.turn("ada", "m", "chat");
    instance.charge({ userId: "ada", model: "m", purpose: "chat", usage }, 0.5, true);
    instance.charge({ userId: "ada", model: "m", purpose: "chat", usage }, 0.5, false);
    instance.opened();
    instance.opened();
    instance.gadgetCreated("ada");
    instance.gadgetCreated("ada");
    instance.gadgetOpened("1", "bob", true);
    instance.gadgetOpened("1", "bob", true);
    instance.connectionCall({ vendor: "github", source: "chat", userId: "ada", resource: "issue" });
    instance.connectionCall({ vendor: "github", source: "chat", userId: "ada", resource: "issue" });
    expect(pendings()).toBe(1);
    expect(instance.dueAt()).toBe(stored()!.since + USAGE_FLUSH_DELAY_MS);
    expect(stored()!.batch.usage).toHaveLength(1);
    expect(stored()!.batch.usage![0]).toMatchObject(
        { turns: 1, calls: 2, input: 20, cost: 1, confirmedCost: 0.5 });

    await instance.flush(true);
    expect(sent).toEqual([]);
    await instance.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ workspaceId: "w1", opened: [expect.any(String)],
      gadgetsCreated: [{ userId: "ada", count: 2 }], gadgetCount: 4,
      gadgetOpens: [{ gadgetId: "1", userId: "bob", other: true }],
      connectionCalls: [{ vendor: "github", calls: 2 }] });
    expect(stored()).toBeUndefined();
    expect(instance.dueAt()).toBeUndefined();
  });

  it("keeps a batch whose send failed, with what was gathered meanwhile", async () => {
    let fail = true;
    let sent: UsageBatch[] = [];
    let { instance, stored } = recorder(async batch => {
      // Gathered while the send is in flight.
      instance.charge({ userId: "ada", model: "m", purpose: "chat", usage }, 1, false);
      if (fail) throw new Error("unreachable");
      sent.push(batch);
    });
    instance.charge({ userId: "ada", model: "m", purpose: "chat", usage }, 1, false);
    await instance.flush();
    expect(stored()!.batch.usage![0]).toMatchObject({ calls: 2, cost: 2 });
    fail = false;
    await instance.flush();
    expect(sent[0].usage![0]).toMatchObject({ calls: 2, cost: 2 });
    // What the successful send gathered meanwhile waits for the next.
    expect(stored()!.batch.usage![0]).toMatchObject({ calls: 1 });
  });

  it("sends what is left, and no gadgets, when the workspace is deleted", async () => {
    let sent: UsageBatch[] = [];
    let { instance, stored } = recorder(async batch => { sent.push(batch); });
    instance.gadgetCreated("ada");
    await instance.deleted();
    expect(sent).toMatchObject([{ gadgetsCreated: [{ count: 1 }], gadgetCount: 0 }]);
  });
});
