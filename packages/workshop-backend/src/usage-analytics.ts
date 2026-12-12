import type { UsageMetricInput } from "@gadgets/observability/metrics";
import { METRIC_DATASET, USAGE_V1_DISCRIMINATOR } from "@gadgets/observability/metrics-schema";
import { createWorkshopLogger } from "./observability.js";
import type { UsageBatch } from "./usage-store.js";

const logger = createWorkshopLogger("workshop.usage");

/** Connection calls over a window by vendor, source, resource type and action kind (`""` for
 * none), from `usage/v1` (see UsageAnalytics.connectionCalls). */
export type ConnectionCalls =
  { vendor: string; source: string; resource: string; action: string; calls: number }[];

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
 * The sums of the admin usage views that Analytics Engine answers where the deployment binds it,
 * read from the `usage/v1` points the usage store writes (see recordUsage() in
 * @gadgets/observability/metrics) through the Analytics SQL binding, over a window of whole UTC
 * days, `from` to `to` (YYYY-MM-DD, inclusive).
 *
 * Only sums: the binding weights `count()` and `sum()` by each point's sample interval itself,
 * so they estimate what was written however Analytics Engine sampled it, while counts of distinct
 * values cannot be weighted and fell far short on a real account, where points were sampled at
 * write from a few a person a second. Those, and everything the views sort by, the usage store
 * keeps exactly. Analytics Engine keeps three months, so a window reaching further back counts
 * what is left of it.
 */
export class UsageAnalytics {
  constructor(private binding: AnalyticsSQLBinding, private dataset = METRIC_DATASET) {}

  /** Connection calls by vendor, source, resource type and action kind. Points are written
   * within a day of their day, so a timestamp bound (which the SQL insists on) a day before
   * `from` lets Analytics Engine skip older data without missing any. */
  async connectionCalls(from: string, to: string): Promise<ConnectionCalls> {
    if (!DAY.test(from) || !DAY.test(to)) throw new Error("usage window days must be YYYY-MM-DD");
    let days = Math.round((Date.now() - Date.parse(from)) / DAY_MS) + 2;
    let query = `SELECT blob12 AS vendor, blob9 AS source, blob13 AS resource, blob14 AS action,
        sum(double3) AS calls
      FROM events.analyticsEngine."${this.dataset}"
      WHERE blob1 = :family AND blob2 = 'connection.call' AND blob8 >= :from AND blob8 <= :to
        AND timestamp >= NOW() - INTERVAL '${days}' DAY
      GROUP BY vendor, source, resource, action`;
    try {
      let { data } = await this.binding.query<ConnectionCalls[number]>(
        { query, params: { family: USAGE_V1_DISCRIMINATOR, from, to } });
      return data.map(row => ({ ...row, calls: Math.round(Number(row.calls)) }));
    } catch (error) {
      logger.warn("usage analytics query failed", { event: "usage.analytics.query.failed", error });
      throw error;
    }
  }
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60_000;
