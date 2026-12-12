import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { encodeUsagePoint } from "@gadgets/observability/metrics";
import type { UserDirectoryDurableObject } from "../src/user-directory.js";
import { UsageAnalytics, usagePoints } from "../src/usage-analytics.js";
import { UsageDurableObject } from "../src/usage.js";
import { UsageStore, type DirectoryCounts, type UsageBatch } from "../src/usage-store.js";
// Load the whole backend (the pool's `main`) up front, as usage.test.ts does.
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER_DIRECTORY: DurableObjectNamespace<UserDirectoryDurableObject>;
    TEST_USAGE: DurableObjectNamespace<UsageDurableObject>;
  }
}

const NOW = Date.UTC(2026, 11, 12, 12);
const NO_DIRECTORY: DirectoryCounts = {
  users: 0, usersCreated: { value: 0, previous: 0 }, workspaces: 0,
  workspacesCreated: { value: 0, previous: 0 },
};
const ADA = "a".repeat(64);
const GRACE = "b".repeat(64);
const WS = "c".repeat(64);

// A fake Analytics SQL binding: every query it is asked, and for each the rows of the first
// answer whose key the query holds.
function fakeSql(answers: Record<string, Record<string, unknown>[]>) {
  let queries: string[] = [];
  let params: unknown[] = [];
  let binding: AnalyticsSQLBinding = {
    query: async <T extends Record<string, unknown>>(request: AnalyticsSQLQuery) => {
      let { query } = request;
      queries.push(query);
      params.push(request.params);
      let found = Object.keys(answers).find(key => query.includes(key));
      let data = (found === undefined ? [] : answers[found]) as T[];
      return { data, rows: data.length, statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 1 } };
    },
  };
  return { binding, queries, params };
}

const BATCH: UsageBatch = {
  workspaceId: WS,
  usage: [
    { day: "2026-12-12", userId: "ada@example.com", model: "claude-sonnet-5-5", purpose: "chat",
      calls: 3, turns: 1, input: 100, output: 10, cacheRead: 20, cacheWrite: 5, cost: 0.5,
      confirmedCost: 0.5 },
    { day: "2026-12-12", userId: "ada@example.com", model: "claude-sonnet-5-5", purpose: "agent",
      calls: 0, turns: 2, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0,
      confirmedCost: 0 },
  ],
  gadgetOpens: [{ day: "2026-12-12", gadgetId: "4", userId: "grace@example.com", other: true }],
  gadgetRuns: [{ day: "2026-12-12", gadgetId: "4", runs: 5 }],
  connectionCalls: [
    { day: "2026-12-12", vendor: "google", source: "gadget", userId: "grace@example.com",
      resource: "drive-folder", action: "Send email", gadgetId: "4", calls: 2 },
    { day: "2026-12-12", vendor: "github", source: "chat", userId: "ada@example.com", calls: 1 },
  ],
  blueprintUses: [{ blueprintId: "bp", title: "Tracker", day: "2026-12-12",
    userId: "grace@example.com", kind: "workspace" }],
  about: { title: "Ada's", owner: "ada@example.com", gadgets: [
    { gadgetId: "4", title: "Planner", created: "2026-12-01" }] },
};
const REFS: Record<string, string> = { "ada@example.com": ADA, "grace@example.com": GRACE };

describe("usagePoints", () => {
  it("writes a batch as usage/v1 points, people by their user ids, runs charged to the owner", () => {
    expect(usagePoints(BATCH, userId => REFS[userId])).toEqual([
      { eventType: "model", actorId: ADA, workspaceId: WS, day: "2026-12-12", source: "chat",
        model: "claude-sonnet-5-5", count: 3, cost: 0.5, inputTokens: 125, outputTokens: 10 },
      { eventType: "turn", actorId: ADA, workspaceId: WS, day: "2026-12-12", source: "chat",
        model: "claude-sonnet-5-5", count: 1 },
      { eventType: "turn", actorId: ADA, workspaceId: WS, day: "2026-12-12", source: "agent",
        model: "claude-sonnet-5-5", count: 2 },
      { eventType: "gadget.open", actorId: GRACE, ownerId: ADA, workspaceId: WS,
        day: "2026-12-12", gadgetId: 4 },
      { eventType: "gadget.run", actorId: ADA, workspaceId: WS, day: "2026-12-12", gadgetId: 4,
        count: 5 },
      { eventType: "connection.call", actorId: GRACE, workspaceId: WS, day: "2026-12-12",
        source: "gadget", vendorId: "google", resourceType: "drive-folder",
        actionKind: "Send email", callKind: "action", count: 2, gadgetId: 4 },
      { eventType: "connection.call", actorId: ADA, workspaceId: WS, day: "2026-12-12",
        source: "chat", vendorId: "github", resourceType: undefined, actionKind: undefined,
        callKind: "read", count: 1 },
      { eventType: "blueprint.copy", actorId: GRACE, workspaceId: WS, day: "2026-12-12" },
    ]);
  });
});

describe("UsageAnalytics", () => {
  it("sums one window's connection calls with parameters, from the dataset it names", async () => {
    let { binding, queries, params } = fakeSql({ "AS calls": [{ vendor: "google",
      source: "gadget", resource: "drive-folder", action: "Send email", calls: 2.4 }] });
    expect(await new UsageAnalytics(binding, "gadgets_usage_verify")
        .connectionCalls("2026-12-06", "2026-12-12")).toEqual([{ vendor: "google",
      source: "gadget", resource: "drive-folder", action: "Send email", calls: 2 }]);
    let [query] = queries;
    expect(query).toContain(`FROM events.analyticsEngine."gadgets_usage_verify"`);
    expect(query).toContain("blob1 = :family AND blob2 = 'connection.call'");
    expect(query).toContain("blob8 >= :from AND blob8 <= :to");
    expect(query).toMatch(/timestamp >= NOW\(\) - INTERVAL '\d+' DAY/);
    // The binding weights sums itself, and refuses ORDER BY on a column it has aliased.
    expect(query).not.toMatch(/sample_?interval|ORDER BY|DISTINCT/i);
    expect(params).toEqual([{ family: "usage/v1", from: "2026-12-06", to: "2026-12-12" }]);
  });

  it("refuses a day that is not one, rather than put it in a query", async () => {
    let { binding, queries } = fakeSql({});
    await expect(new UsageAnalytics(binding).connectionCalls("2026-12-06' OR '1", "2026-12-12"))
        .rejects.toThrow("YYYY-MM-DD");
    expect(queries).toEqual([]);
  });

  it("passes a failed query's error on", async () => {
    let binding: AnalyticsSQLBinding = { query: () => Promise.reject(new Error("refused")) };
    await expect(new UsageAnalytics(binding).connectionCalls("2026-12-06", "2026-12-12"))
        .rejects.toThrow("refused");
  });
});

describe("UsageStore without connection detail", () => {
  it("keeps everything but calls by resource and action, and reads those it is given", async () => {
    let result = await runInDurableObject(env.TEST_USAGE.getByName(crypto.randomUUID()),
        (_instance, state) => {
          let store = new UsageStore(state.storage.sql);
          store.record({ ...BATCH, workspaceId: "w1" }, new Map(), false);
          let rows = (table: string) => state.storage.sql
              .exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
          return {
            tables: ["connection_daily", "gadget_use_days", "gadget_stats_daily", "gadget_services",
              "connection_people_days", "connection_workspace_days"].map(rows),
            overview: store.overview(7, NOW, NO_DIRECTORY),
            people: store.people({ days: 7, sort: "peopleReached", direction: "desc", offset: 0,
              limit: 10 }, NOW, [{ id: "ada@example.com", name: "Ada" },
              { id: "grace@example.com", name: "Grace" }]),
            gadgets: store.gadgets({ days: 7, sort: "users", direction: "desc", query: "",
              offset: 0, limit: 10 }, NOW),
            connections: store.connections(7, NOW, [{ vendor: "google", source: "gadget",
              resource: "drive-folder", action: "Send email", calls: 2 }]),
          };
        });
    // Only connection_daily is left to Analytics Engine; distinct counts and sort keys stay.
    expect(result.tables).toEqual([0, 1, 1, 1, 2, 2]);
    expect(result.overview.connections).toEqual({ calls: { value: 3, previous: 0 },
      actionsTaken: { value: 2, previous: 0 } });
    expect(result.people.people.map(person =>
      [person.id, person.gadgetsUsed, person.peopleReached])).toEqual([
      ["ada@example.com", 0, 1], ["grace@example.com", 1, 0],
    ]);
    expect(result.gadgets.gadgets).toMatchObject([{ title: "Planner", opens: 1, users: 1,
      usersBesidesOwner: 1, runs: 5, services: ["google"], lastUsed: "2026-12-12" }]);
    expect(result.connections).toMatchObject([
      { vendorId: "google", calls: { value: 2 }, actions: 2, people: 1, workspaces: 1,
        bySource: expect.arrayContaining([{ source: "gadget", calls: 2 }]),
        topResourceTypes: [{ name: "drive-folder", calls: 2 }],
        topActions: [{ name: "Send email", calls: 2 }] },
      // Called, and counted from the store, though Analytics Engine had none of its calls yet.
      { vendorId: "github", calls: { value: 1 }, people: 1, topActions: [] },
    ]);
  });
});

describe("UsageDurableObject with Analytics Engine", () => {
  it("writes each batch's points, keeps what one invocation may not write, and reads calls back",
      async () => {
        let written: AnalyticsEngineDataPoint[] = [];
        let { binding, queries } = fakeSql({ "AS calls": [{ vendor: "google", source: "agent",
          resource: "drive-folder", action: "", calls: 7 }] });
        let today = new Date().toISOString().slice(0, 10);
        await runInDurableObject(env.TEST_USAGE.getByName(crypto.randomUUID()),
            async (_instance, state) => {
              // recordUsage() writes to the ambient binding, as a deployment's are.
              let metrics = { writeDataPoint: (point?: AnalyticsEngineDataPoint) =>
                void written.push(point!) };
              (env as { METRICS?: AnalyticsEngineDataset }).METRICS = metrics;
              let usage = new UsageDurableObject(state,
                  { ...env, METRICS: metrics, USAGE_ANALYTICS: binding });
              let lin = state.exports.UserDurableObject.idFromName("lin@example.com").toString();
              let opens = Array.from({ length: 250 }, (_, i) =>
                ({ day: today, gadgetId: String(i), userId: "lin@example.com", other: false }));
              await usage.record({ workspaceId: WS, gadgetOpens: opens });
              expect(written).toHaveLength(200);
              expect(written[0]).toEqual(encodeUsagePoint({ eventType: "gadget.open",
                actorId: lin, workspaceId: WS, day: today, gadgetId: 0 }));
              let rows = (table: string) => state.storage.sql
                  .exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
              // Opens stay in the store, whose distinct counts the views sort by.
              expect(rows("gadget_use_days")).toBe(250);
              expect(rows("queued_points")).toBe(50);
              // The next batch writes what waited first.
              await usage.record({ workspaceId: WS, connectionCalls: [{ day: today,
                vendor: "google", source: "agent", userId: "lin@example.com",
                resource: "drive-folder", calls: 7 }] });
              expect(written).toHaveLength(251);
              expect(rows("queued_points")).toBe(0);
              expect(rows("connection_daily")).toBe(0);

              expect(await usage.connections(30)).toMatchObject([{ vendorId: "google",
                calls: { value: 7 }, people: 1, topResourceTypes: [{ name: "drive-folder",
                  calls: 7 }] }]);
              expect(queries).toHaveLength(1);
            }).finally(() => delete (env as { METRICS?: AnalyticsEngineDataset }).METRICS);
      });
});
