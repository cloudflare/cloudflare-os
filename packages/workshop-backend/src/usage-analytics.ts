import type { UsageMetricInput } from "@gadgets/observability/metrics";
import { METRIC_DATASET, USAGE_V1_DISCRIMINATOR } from "@gadgets/observability/metrics-schema";
import { createWorkshopLogger } from "./observability.js";
import type { UsageBatch } from "./usage-store.js";

const logger = createWorkshopLogger("workshop.usage");

/** What people did with one gadget over a window, from `usage/v1` (see UsageAnalytics.gadgets). */
export type GadgetDetail = {
  opens: number; users: number; others: number; runs: number; services: string[];
};

/** Connection calls over a window, from `usage/v1` (see UsageAnalytics.connections). */
export type ConnectionDetail = {
  /** Calls by vendor, source, resource type and action kind (`""` for none). */
  calls: { vendor: string; source: string; resource: string; action: string; calls: number }[];
  /** People and workspaces that called each vendor. */
  reach: Map<string, { people: number; workspaces: number }>;
};

/**
 * The `usage/v1` points (see USAGE_EVENT_TYPES) that stand for `batch`, its people named by
 * `userRef` (a canonical id's user Durable Object hex id): its model use and turns, gadget opens
 * and runs, connection calls and blueprint copies. A gadget's run is charged to its workspace's
 * owner, as is its open's `ownerId`.
 */
export function usagePoints(batch: UsageBatch, userRef: (userId: string) => string):
    UsageMetricInput[] {
  let workspaceId = batch.workspaceId;
  let owner = batch.about?.owner === undefined ? undefined : userRef(batch.about.owner);
  let points: UsageMetricInput[] = [];
  for (let row of batch.usage ?? []) {
    let common = { actorId: userRef(row.userId), workspaceId, day: row.day, source: row.purpose,
      model: row.model };
    if (row.calls > 0 || row.cost !== 0) {
      points.push({ eventType: "model", ...common, count: row.calls, cost: row.cost,
        inputTokens: row.input + row.cacheRead + row.cacheWrite, outputTokens: row.output });
    }
    if (row.turns > 0) points.push({ eventType: "turn", ...common, count: row.turns });
  }
  for (let open of batch.gadgetOpens ?? []) {
    points.push({ eventType: "gadget.open", actorId: userRef(open.userId), ownerId: owner,
      workspaceId, day: open.day, gadgetId: Number(open.gadgetId) });
  }
  for (let run of batch.gadgetRuns ?? []) {
    points.push({ eventType: "gadget.run", actorId: owner, workspaceId, day: run.day,
      gadgetId: Number(run.gadgetId), count: run.runs });
  }
  for (let call of batch.connectionCalls ?? []) {
    points.push({ eventType: "connection.call", actorId: userRef(call.userId), workspaceId,
      day: call.day, source: call.source, vendorId: call.vendor, resourceType: call.resource,
      actionKind: call.action, callKind: call.action ? "action" : "read", count: call.calls,
      ...call.gadgetId !== undefined && { gadgetId: Number(call.gadgetId) } });
  }
  for (let use of batch.blueprintUses ?? []) {
    points.push({ eventType: "blueprint.copy", actorId: userRef(use.userId), workspaceId,
      day: use.day });
  }
  return points;
}

/**
 * The detail of the admin usage views, read from the `usage/v1` points the usage store writes to
 * Analytics Engine (see recordUsage() in @gadgets/observability/metrics) through the Analytics SQL
 * binding: what each gadget, person and connection did over a window of whole UTC days, `from` to
 * `to` (YYYY-MM-DD, inclusive). People are their user Durable Objects' hex ids, gadgets
 * `<workspace>/<gadget>`, for the caller to name.
 *
 * Sums are weighted by `_sample_interval`, so they estimate what was written however Analytics
 * Engine sampled it. Counts of distinct people, gadgets and workspaces are not weighted, and are
 * exact only where nothing was sampled: each person's points share an index (see usageIndex()), so
 * a person's own counts suffer first, and only once that person writes a great deal. Analytics
 * Engine keeps three months, so a window reaching further back counts what is left of it.
 */
export class UsageAnalytics {
  constructor(private binding: AnalyticsSQLBinding, private dataset = METRIC_DATASET) {}

  /** For each person, the gadgets they opened, and the other people who opened theirs. */
  async people(from: string, to: string): Promise<{
    gadgetsUsed: Map<string, number>; peopleReached: Map<string, number>;
  }> {
    let [used, reached] = await Promise.all([
      this.#query<{ person: string; n: number }>("people.gadgets_used",
        `SELECT blob4 AS person, count(DISTINCT blob11) AS n
         FROM ${this.#from("gadget.open", from, to)}
         GROUP BY person`),
      this.#query<{ owner: string; n: number }>("people.reached",
        `SELECT blob5 AS owner, count(DISTINCT blob4) AS n
         FROM ${this.#from("gadget.open", from, to)} AND blob5 != '' AND blob4 != blob5
         GROUP BY owner`),
    ]);
    return {
      gadgetsUsed: new Map(used.flatMap(row => person(row.person, row.n))),
      peopleReached: new Map(reached.flatMap(row => person(row.owner, row.n))),
    };
  }

  /** For each gadget opened, woken or calling a connection: its opens (one a person a day), the
   * people who opened it and how many of them were not its workspace's owner, the hook firings
   * that woke it, and the vendors its calls reached. */
  async gadgets(from: string, to: string): Promise<Map<string, GadgetDetail>> {
    let [opens, others, runs, services] = await Promise.all([
      this.#query<{ gadget: string; opens: number; users: number }>("gadgets.opens",
        `SELECT blob11 AS gadget, sum(_sample_interval * double3) AS opens,
           count(DISTINCT blob4) AS users
         FROM ${this.#from("gadget.open", from, to)}
         GROUP BY gadget`),
      this.#query<{ gadget: string; n: number }>("gadgets.others",
        `SELECT blob11 AS gadget, count(DISTINCT blob4) AS n
         FROM ${this.#from("gadget.open", from, to)} AND blob4 != blob5
         GROUP BY gadget`),
      this.#query<{ gadget: string; n: number }>("gadgets.runs",
        `SELECT blob11 AS gadget, sum(_sample_interval * double3) AS n
         FROM ${this.#from("gadget.run", from, to)}
         GROUP BY gadget`),
      this.#query<{ gadget: string; vendor: string }>("gadgets.services",
        `SELECT blob11 AS gadget, blob12 AS vendor
         FROM ${this.#from("connection.call", from, to)} AND blob11 != ''
         GROUP BY gadget, vendor ORDER BY vendor`),
    ]);
    let gadgets = new Map<string, GadgetDetail>();
    let gadget = (ref: string) => {
      let key = gadgetKey(ref);
      if (key === undefined) return undefined;
      let entry = gadgets.get(key);
      if (!entry) gadgets.set(key, entry = { opens: 0, users: 0, others: 0, runs: 0, services: [] });
      return entry;
    };
    for (let row of opens) {
      let entry = gadget(row.gadget);
      if (entry) [entry.opens, entry.users] = [Math.round(Number(row.opens)), Number(row.users)];
    }
    for (let row of others) {
      let entry = gadget(row.gadget);
      if (entry) entry.others = Number(row.n);
    }
    for (let row of runs) {
      let entry = gadget(row.gadget);
      if (entry) entry.runs = Math.round(Number(row.n));
    }
    for (let row of services) gadget(row.gadget)?.services.push(row.vendor);
    return gadgets;
  }

  /** Connection calls by vendor, source, resource type and action kind, and the people and
   * workspaces that made them. */
  async connections(from: string, to: string): Promise<ConnectionDetail> {
    let [calls, reach] = await Promise.all([
      this.#query<{ vendor: string; source: string; resource: string; action: string;
                    calls: number }>("connections.calls",
        `SELECT blob12 AS vendor, blob9 AS source, blob13 AS resource, blob14 AS action,
           sum(_sample_interval * double3) AS calls
         FROM ${this.#from("connection.call", from, to)}
         GROUP BY vendor, source, resource, action`),
      this.#query<{ vendor: string; people: number; workspaces: number }>("connections.reach",
        `SELECT blob12 AS vendor, count(DISTINCT blob4) AS people,
           count(DISTINCT blob6) AS workspaces
         FROM ${this.#from("connection.call", from, to)}
         GROUP BY vendor`),
    ]);
    return {
      calls: calls.map(row => ({ ...row, calls: Math.round(Number(row.calls)) })),
      reach: new Map(reach.map(row =>
        [row.vendor, { people: Number(row.people), workspaces: Number(row.workspaces) }])),
    };
  }

  // The dataset's `eventType` points for days `from` to `to`, as a FROM clause and its WHERE.
  // Every value is the caller's own, never a user's: event types are constants, days are
  // YYYY-MM-DD (checked). Points are written within a day of their day, so a timestamp bound a
  // day before `from` lets Analytics Engine skip older data without missing any.
  #from(eventType: string, from: string, to: string): string {
    if (!DAY.test(from) || !DAY.test(to)) throw new Error("usage window days must be YYYY-MM-DD");
    let days = Math.round((Date.now() - Date.parse(from)) / DAY_MS) + 2;
    return `events.analyticsEngine."${this.dataset}"
      WHERE blob1 = '${USAGE_V1_DISCRIMINATOR}' AND blob2 = '${eventType}'
        AND timestamp >= NOW() - INTERVAL '${days}' DAY
        AND blob8 >= '${from}' AND blob8 <= '${to}'`;
  }

  async #query<T extends Record<string, unknown>>(name: string, query: string): Promise<T[]> {
    try {
      return (await this.binding.query<T>({ query })).data;
    } catch (error) {
      logger.warn("usage analytics query failed", {
        event: "usage.analytics.query.failed", operation: name, error,
      });
      throw error;
    }
  }
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60_000;

// `[hexId, n]` for a `usr_<hex>` ref, or nothing for an unattributed or invalid one.
function person(ref: string, n: unknown): [string, number][] {
  return ref.startsWith("usr_") ? [[ref.slice(4), Number(n)]] : [];
}

// `<workspace>/<gadget>` for a `ws_<workspace>/<gadget>` ref.
function gadgetKey(ref: string): string | undefined {
  return ref.startsWith("ws_") && ref.includes("/") ? ref.slice(3) : undefined;
}
