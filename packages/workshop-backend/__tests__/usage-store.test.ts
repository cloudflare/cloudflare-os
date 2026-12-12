import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { UserDirectoryDurableObject } from "../src/user-directory.js";
import { UsageStore, usageWindow, type UsageRow } from "../src/usage-store.js";
// Load the whole backend (the pool's `main`) up front, as user-directory.test.ts does.
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER_DIRECTORY: DurableObjectNamespace<UserDirectoryDurableObject>;
  }
}

// Noon UTC on Saturday 12 December 2026: a 7-day window is 6-12 December, the one before it
// 29 November to 5 December.
const NOW = Date.UTC(2026, 11, 12, 12);
const DAY_MS = 24 * 60 * 60_000;

function directory(name: string) {
  return env.TEST_USER_DIRECTORY.getByName(`${name}-${crypto.randomUUID()}`);
}

// Runs `body` with a store over the directory's own tables (the directory created them).
function withStore<T>(stub: DurableObjectStub<UserDirectoryDurableObject>,
                      body: (store: UsageStore) => T): Promise<T> {
  return runInDurableObject(stub, (_instance, state) => body(new UsageStore(state.storage.sql)));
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
  it("counts active days from sessions and workspace activity, per window", async () => {
    const stub = directory("active");
    let at = (day: number) => new Date(Date.UTC(2026, 11, day, 9));
    await stub.syncUser({ id: "ada@example.com", name: "Ada" }, 0,
        { created: at(1), lastLogin: at(3) });
    // A second session the same day counts the day once.
    await stub.syncUser({ id: "ada@example.com", name: "Ada" }, 0, { lastLogin: at(10) });
    await stub.syncUser({ id: "ada@example.com", name: "Ada" }, 0,
        { lastLogin: new Date(at(10).getTime() + 3_600_000) });
    await stub.syncUser({ id: "grace@example.com", name: "Grace" }, 0,
        { created: at(8), lastLogin: at(11) });
    await stub.syncWorkspace({ id: "w1", title: "One", ownerId: "ada@example.com",
      created: at(2), lastActive: at(4) }, 1);
    await stub.syncWorkspace({ id: "w1", title: "One", ownerId: "ada@example.com",
      lastActive: at(12) }, 1);
    await stub.syncWorkspace({ id: "w2", title: "Two", ownerId: "grace@example.com",
      created: at(9) }, 1);

    let overview = await withStore(stub, store => store.overview(7, NOW));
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

  it("rolls usage up on write and reports spend by model, purpose and day", async () => {
    const stub = directory("spend");
    await stub.recordUsage({ workspaceId: "w1", usage: [
      row("2026-12-12", "ada@example.com", { turns: 1, calls: 0, input: 0, output: 0 }),
      row("2026-12-12", "ada@example.com", { cost: 1.5, confirmedCost: 1.5, cacheRead: 900 }),
    ] });
    // A second batch for the same key adds to it.
    await stub.recordUsage({ workspaceId: "w1", usage: [
      row("2026-12-12", "ada@example.com", { cost: 0.5 }),
      row("2026-12-11", "grace@example.com", { purpose: "automation", turns: 1, cost: 2 }),
      row("2026-12-01", "ada@example.com", { model: "gpt-5.2", cost: 4 }),
      row("2026-11-20", "ada@example.com", { purpose: "housekeeping", cost: 0.25 }),
    ] });

    let overview = await withStore(stub, store => store.overview(7, NOW));
    expect(overview.spend.total).toEqual({ value: 4, previous: 4 });
    expect(overview.spend.confirmed).toBe(1.5);
    // December so far is 8 dollars over 12 days, carried on to 31.
    expect(overview.spend.month).toEqual(
        { month: "2026-12", toDate: 8, projected: 20.6667 });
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
      { day: "2026-12-11", active: 0, builders: 0, spend: 2 },
      { day: "2026-12-12", active: 0, builders: 1, spend: 2 },
    ]);
  });

  it("lists the most spent-on models and sums the rest as other", async () => {
    const stub = directory("models");
    await stub.recordUsage({ workspaceId: "w1", usage: Array.from({ length: 10 }, (_, i) =>
      row("2026-12-12", "ada@example.com", { model: `model-${i}`, cost: 10 - i })) });
    let { byModel } = (await withStore(stub, store => store.overview(7, NOW))).spend;
    expect(byModel.map(model => model.model)).toEqual(
        ["model-0", "model-1", "model-2", "model-3", "model-4", "model-5", "model-6", "other"]);
    expect(byModel[7]).toMatchObject({ cost: 3 + 2 + 1, calls: 3 });
  });

  it("counts gadgets made per window", async () => {
    const stub = directory("gadgets");
    await stub.recordUsage({ workspaceId: "w1", gadgetsCreated: [
      { day: "2026-12-12", userId: "ada@example.com", count: 2 },
      { day: "2026-12-01", userId: "ada@example.com", count: 1 },
    ] });
    await stub.recordUsage({ workspaceId: "w1", gadgetsCreated: [
      { day: "2026-12-12", userId: "ada@example.com", count: 1 },
    ] });
    let overview = await withStore(stub, store => store.overview(7, NOW));
    expect(overview.gadgets.created).toEqual({ value: 3, previous: 1 });
  });

  it("pages people by spend, active days, last session or name, matching a query", async () => {
    const stub = directory("people");
    let login = (day: number) => ({ lastLogin: new Date(Date.UTC(2026, 11, day, 9)) });
    await stub.syncUser({ id: "ada@example.com", name: "Ada" }, 0, login(12));
    await stub.syncUser({ id: "ada@example.com", name: "Ada" }, 0, login(11));
    await stub.syncUser({ id: "bob@example.com", name: "bob" }, 0, login(7));
    await stub.syncUser({ id: "cy@example.com", name: "Cy" }, 0);
    await stub.recordUsage({ workspaceId: "w1", usage: [
      row("2026-12-12", "bob@example.com", { turns: 2, cost: 3, model: "gpt-5.2" }),
      row("2026-12-11", "bob@example.com", { cost: 1 }),
      row("2026-12-10", "ada@example.com", { turns: 1, cost: 1 }),
      // Before the window: no part of it.
      row("2026-11-01", "ada@example.com", { cost: 100 }),
    ] });
    await stub.recordUsage({ workspaceId: "w2", usage: [
      row("2026-12-12", "bob@example.com", { turns: 1, cost: 0.5, purpose: "automation" }),
    ] });

    let page = await withStore(stub, store => store.people(
        { days: 7, sort: "spend", query: "", offset: 0, limit: 2 }, NOW));
    expect(page).toEqual({ total: 3, next: 2, people: [
      // Workspaces count any spend charged to them (w2's is an automation); turns, chat turns.
      { id: "bob@example.com", name: "bob", lastActive: Date.UTC(2026, 11, 7, 9), activeDays: 1,
        workspaces: 2, turns: 2, spend: 4.5, topModel: "gpt-5.2" },
      { id: "ada@example.com", name: "Ada", lastActive: Date.UTC(2026, 11, 12, 9),
        activeDays: 2, workspaces: 1, turns: 1, spend: 1, topModel: "claude-sonnet-5-5" },
    ] });
    let rest = await withStore(stub, store => store.people(
        { days: 7, sort: "spend", query: "", offset: 2, limit: 2 }, NOW));
    expect(rest).toEqual({ total: 3, people: [
      { id: "cy@example.com", name: "Cy", activeDays: 0, workspaces: 0, turns: 0, spend: 0 },
    ] });

    let ids = async (sort: "activeDays" | "lastActive" | "name", query = "") =>
      (await withStore(stub, store => store.people(
          { days: 7, sort, query, offset: 0, limit: 10 }, NOW))).people.map(person => person.id);
    expect(await ids("activeDays")).toEqual(
        ["ada@example.com", "bob@example.com", "cy@example.com"]);
    expect(await ids("lastActive")).toEqual(
        ["ada@example.com", "bob@example.com", "cy@example.com"]);
    expect(await ids("name")).toEqual(["ada@example.com", "bob@example.com", "cy@example.com"]);
    expect(await ids("name", "B")).toEqual(["bob@example.com"]);
  });

  it("names blueprints by ref, and estimates build cost, adapting cost and what reuse saved",
      async () => {
    const stub = directory("blueprints");
    let created = new Date(Date.UTC(2026, 11, 1));
    await stub.syncWorkspace(
        { id: "source", title: "Source", ownerId: "ada@example.com", created }, 1);
    // Making the blueprint cost 10 dollars, all before it was published.
    await stub.recordUsage({ workspaceId: "source", usage: [
      row("2026-12-01", "ada@example.com", { cost: 10 }),
    ], published: [{ blueprintId: "secret-id", title: "Expense Tracker",
      author: { id: "ada@example.com", name: "Ada" } }] });
    // Later spend there is not part of it.
    await stub.recordUsage({ workspaceId: "source", usage: [
      row("2026-12-12", "ada@example.com", { cost: 5 }),
    ] });

    // Two new workspaces from it in the window, adapting for 2 and 14 dollars, and one before.
    let use = (workspaceId: string, day: string, userId: string) => stub.recordUsage({
      workspaceId, blueprintUses: [
        { blueprintId: "secret-id", title: "Old title", day, userId, kind: "workspace" }],
    });
    await use("w1", "2026-12-08", "bob@example.com");
    await stub.recordUsage({ workspaceId: "w1", usage: [
      row("2026-12-07", "bob@example.com", { cost: 50 }),  // before it was made: not adapting
      row("2026-12-08", "bob@example.com", { cost: 2 }),
    ] });
    await use("w2", "2026-12-10", "cy@example.com");
    await stub.recordUsage({ workspaceId: "w2", usage: [
      row("2026-12-11", "cy@example.com", { cost: 14 }),
    ] });
    await use("w3", "2026-12-01", "cy@example.com");
    // A blueprint published elsewhere, used once by an agent.
    await stub.recordUsage({ workspaceId: "w4", blueprintUses: [{ blueprintId: "other-id",
      title: "Standup Notes", day: "2026-12-12", userId: "bob@example.com", kind: "added",
      author: { id: "dee@example.com", name: "Dee" } }] });

    let blueprints = await withStore(stub, store => store.blueprints(7, NOW));
    expect(blueprints).toEqual([
      { ref: 1, title: "Expense Tracker", author: { id: "ada@example.com", name: "Ada" },
        bundled: false, instantiations: { value: 2, previous: 1 }, adopters: 2, buildCost: 10,
        adaptCost: 8, saved: 8, lastUsed: "2026-12-10", byDay: [0, 0, 1, 0, 1, 0, 0] },
      { ref: 2, title: "Standup Notes", author: { id: "dee@example.com", name: "Dee" },
        bundled: false, instantiations: { value: 1, previous: 0 }, adopters: 1, adaptCost: 0,
        lastUsed: "2026-12-12", byDay: [0, 0, 0, 0, 0, 0, 1] },
    ]);
    expect(JSON.stringify(blueprints)).not.toContain("-id");

    let overview = await withStore(stub, store => store.overview(7, NOW));
    expect(overview.blueprints).toEqual({ instantiations: { value: 3, previous: 1 }, saved: 8 });
  });

  it("leaves out the build cost of a blueprint from a workspace older than the records", async () => {
    const stub = directory("untracked");
    await stub.syncUser({ id: "ada@example.com", name: "Ada" }, 0,
        { lastLogin: new Date(NOW - DAY_MS) });
    await stub.syncWorkspace({ id: "old", title: "Old", ownerId: "ada@example.com",
      created: new Date(NOW - 30 * DAY_MS) }, 1);
    await stub.recordUsage({ workspaceId: "old",
      blueprintUses: [{ blueprintId: "b", title: "B", day: "2026-12-12",
        userId: "ada@example.com", kind: "applied" }],
      published: [{ blueprintId: "b", title: "B", author: { id: "ada@example.com", name: "Ada" } }],
    });
    let [blueprint] = await withStore(stub, store => store.blueprints(7, NOW));
    expect(blueprint.buildCost).toBeUndefined();
    expect(blueprint.saved).toBeUndefined();
  });

  it("serves the AdminApi queries from the directory's clock", async () => {
    const stub = directory("rpc");
    await stub.syncUser({ id: "ada@example.com", name: "Ada" }, 0, { lastLogin: new Date() });
    let overview = await stub.usageOverview(30);
    expect(overview.days).toBe(30);
    expect(overview.byDay).toHaveLength(30);
    expect(overview.people.active.value).toBe(1);
    expect((await stub.usagePeople(
        { days: 30, sort: "name", query: "", offset: 0, limit: 50 })).total).toBe(1);
    expect(await stub.usageBlueprints(30)).toEqual([]);
  });
});
