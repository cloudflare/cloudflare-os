import { describe, expect, it } from "vitest";
import {
  applyPostResponseAggregateFilter,
  applyPostResponseRowFilter,
  assertConfinementModeAllowed,
  buildScopedFilters,
  normalizeFilterKeys,
  redactConfinementErrorMessage,
  shouldUseConfinementFallback,
  shouldWithholdProviderErrorFromLogs,
  summarizeConfinementFilter,
} from "../src/confinement.js";
import type { GatekeeperConfinementSpec } from "../src/metadata/overlay-policy.js";

describe("confinement", () => {
  it("enforces post-response row and groupBy aggregate scope filtering plus error-value scrubbing", () => {
    const spec: GatekeeperConfinementSpec = {
      scopeField: "$metadata.service",
      boundParam: "workerName",
      tokenScopeCoarserThanBoundResource: true,
      filterUnreliable: true,
      fallbackOperation: "POST /query",
      filterBounds: { maxDepth: 2, maxNodes: 6 },
      fieldAliases: [{ stripPrefix: "source." }],
      postFilter: {
        rowField: "$metadata.service",
        dropPoisonedCount: true,
        logEvent: "confinement.dropped",
      },
      modePolicies: {
        traces: "reject-when-scoped",
        calculations: "filter-only-unverifiable",
      },
      redactFilterErrors: true,
    };

    const scoped = buildScopedFilters(
      "alpha",
      { kind: "filter", key: "source.status", operation: "eq", type: "number", value: 500 },
      spec,
    );
    expect(scoped).toHaveLength(2);
    expect(scoped[0]).toMatchObject({ key: "$metadata.service", value: "alpha" });
    expect(scoped[1]).toMatchObject({ key: "status", value: 500 });
    expect(shouldUseConfinementFallback("alpha", true, spec)).toBe(true);

    const rowFiltered = applyPostResponseRowFilter(
      [
        { svc: "alpha" },
        { svc: "beta-foreign" },
      ],
      "alpha",
      (r) => r.svc,
      spec,
    );
    expect(rowFiltered).toEqual({
      rows: [{ svc: "alpha" }],
      droppedCount: 1,
      leakedValues: ["beta-foreign"],
      shouldDropCount: true,
    });

    const aggFiltered = applyPostResponseAggregateFilter(
      [
        {
          aggregates: [
            { groups: [{ key: "$metadata.service", value: "alpha" }], count: 10 },
            { groups: [{ key: "$metadata.service", value: "beta-foreign" }], count: 99 },
          ],
          series: [
            {
              data: [
                { groups: [{ key: "$metadata.service", value: "alpha" }], count: 10 },
                { groups: [{ key: "$metadata.service", value: "beta-foreign" }], count: 99 },
              ],
            },
          ],
         },
      ],
      "alpha",
      new Set(["$metadata.service", "service"]),
      (k) => (k.startsWith("source.") ? k.slice("source.".length) : k),
    );
    expect(aggFiltered.droppedCount).toBe(2);
    expect(aggFiltered.calculations[0]?.aggregates).toHaveLength(1);
    expect(aggFiltered.calculations[0]?.series?.[0]?.data).toHaveLength(1);
    expect(() => assertConfinementModeAllowed("traces", "alpha", spec)).toThrow(/account-scoped/);
     expect(redactConfinementErrorMessage("Invalid handle secret-needle-123 in filter", ["secret-needle-123"], spec)).toBe(
      "Invalid handle [REDACTED] in filter",
    );
    expect(shouldWithholdProviderErrorFromLogs(true, spec)).toBe(true);
   });

  it("caps summarized filter field names at 64 characters", () => {
    const summary = summarizeConfinementFilter({ kind: "filter", key: "k".repeat(5000), operation: "eq", type: "string", value: "x" });
    expect(summary).toBe(`${"k".repeat(64)} eq`);
  });

  it("drops unlabelled aggregate totals and series points when requireScopeGroup is set", () => {
    const filtered = applyPostResponseAggregateFilter(
      [{
        aggregates: [
          { groups: [{ key: "$metadata.service", value: "alpha" }], count: 10 },
          { groups: [{ key: "$metadata.service", value: "beta-foreign" }], count: 99 },
          { count: 109 },
          { groups: [{ key: "$metadata.level", value: "error" }], count: 5 },
        ],
        series: [{
          data: [
            { groups: [{ key: "$metadata.service", value: "alpha" }], count: 10 },
            { count: 109 },
          ],
        }],
      }],
      "alpha",
      new Set(["$metadata.service", "service"]),
      (k) => (k.startsWith("source.") ? k.slice("source.".length) : k),
      { requireScopeGroup: true },
    );
    expect(filtered.droppedCount).toBe(4);
    expect(filtered.calculations[0]?.aggregates).toEqual([
      { groups: [{ key: "$metadata.service", value: "alpha" }], count: 10 },
    ]);
    expect(filtered.calculations[0]?.series?.[0]?.data).toEqual([
      { groups: [{ key: "$metadata.service", value: "alpha" }], count: 10 },
    ]);
  });

  it("drops time-series buckets emptied by scope filtering while keeping mixed buckets (#1398.4)", () => {
    const filtered = applyPostResponseAggregateFilter(
      [
        {
          aggregates: [],
          series: [
            {
              time: "2026-08-14T10:00:00Z",
              data: [{ groups: [{ key: "$metadata.service", value: "beta-foreign" }], count: 9 }],
            },
            {
              time: "2026-08-14T10:01:00Z",
              data: [
                { groups: [{ key: "$metadata.service", value: "beta-foreign" }], count: 4 },
                { groups: [{ key: "$metadata.service", value: "alpha" }], count: 7 },
              ],
            },
            {
              time: "2026-08-14T10:02:00Z",
              data: [],
            },
          ],
        },
      ],
      "alpha",
      new Set(["$metadata.service"]),
      (k) => k,
      { requireScopeGroup: true },
    );
    expect(filtered.droppedCount).toBe(2);
    expect(filtered.calculations[0]?.series).toEqual([
      {
        time: "2026-08-14T10:01:00Z",
        data: [{ groups: [{ key: "$metadata.service", value: "alpha" }], count: 7 }],
      },
      {
        time: "2026-08-14T10:02:00Z",
        data: [],
      },
    ]);
  });

  it("strips extra properties from leaf filter nodes in normalizeFilterKeys", () => {
    const spec: GatekeeperConfinementSpec = {
      scopeField: "$metadata.service",
      boundParam: "workerName",
      tokenScopeCoarserThanBoundResource: true,
      filterUnreliable: false,
      filterBounds: { maxDepth: 2, maxNodes: 6 },
      fieldAliases: [{ stripPrefix: "source." }],
      modePolicies: {},
      redactFilterErrors: false,
    };
    const leafWithExtras = {
      kind: "filter" as const,
      key: "source.user_id",
      operation: "eq" as const,
      type: "string" as const,
      value: "u1",
      filterCombination: "or",
      filters: [{ kind: "filter", key: "$metadata.service", operation: "eq", type: "string", value: "other" }],
      extra: true,
    };
    expect(normalizeFilterKeys(leafWithExtras, spec)).toEqual({
      kind: "filter",
      key: "user_id",
      operation: "eq",
      type: "string",
      value: "u1",
    });
  });
});
