import { describe, expect, it } from "vitest";
import {
  applyPostResponseAggregateFilter,
  applyPostResponseRowFilter,
  assertConfinementModeAllowed,
  buildScopedFilters,
  extractConfinementRowField,
  normalizeFilterKeys,
  shouldUseConfinementFallback,
  shouldWithholdProviderErrorFromLogs,
  summarizeConfinementFilter,
} from "../src/confinement.js";
import { CF_OPERATIONS } from "../src/metadata/generated/cf-catalog.js";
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
        logEvent: "confinement.dropped",
      },
      modePolicies: {
        allowedViews: ["events", "invocations", "calculations"],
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
    expect(shouldUseConfinementFallback(undefined, false, spec)).toBe(false);
    const reliableSpec = { ...spec, filterUnreliable: false };
    expect(shouldUseConfinementFallback("alpha", false, reliableSpec)).toBe(true);
    expect(shouldUseConfinementFallback(undefined, true, reliableSpec)).toBe(true);
    expect(shouldUseConfinementFallback(undefined, false, reliableSpec)).toBe(false);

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
    expect(() => assertConfinementModeAllowed("agents", "alpha", spec)).toThrow(/account-scoped/);
    expect(() => assertConfinementModeAllowed("trace-summaries", "alpha", spec)).toThrow(/account-scoped/);
    expect(() => assertConfinementModeAllowed("events", "alpha", spec)).not.toThrow();
    expect(() => assertConfinementModeAllowed("invocations", "alpha", spec)).not.toThrow();
    expect(() => assertConfinementModeAllowed("calculations", "alpha", spec)).not.toThrow();
    // Account-scoped bindings (undefined boundValue) allow all views.
    expect(() => assertConfinementModeAllowed("agents", undefined, spec)).not.toThrow();
    // Compiled catalog policy for telemetry/query also rejects agents & trace-summaries when scoped.
    const compiledQueryConfinement =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/observability/telemetry/query"].confinement!;
    expect(() =>
      assertConfinementModeAllowed("agents", "alpha", compiledQueryConfinement),
    ).toThrow(/account-scoped/);
    expect(() =>
      assertConfinementModeAllowed("trace-summaries", "alpha", compiledQueryConfinement),
    ).toThrow(/account-scoped/);
    expect(() =>
      assertConfinementModeAllowed("events", "alpha", compiledQueryConfinement),
    ).not.toThrow();
    expect(shouldWithholdProviderErrorFromLogs(true, spec)).toBe(true);
  });

  it("fails closed when bound post-response row filtering is invoked without a postFilter policy (1398-P26-2)", () => {
    const specWithoutPostFilter: GatekeeperConfinementSpec = {
      scopeField: "$metadata.service",
      boundParam: "workerName",
      tokenScopeCoarserThanBoundResource: true,
      filterUnreliable: true,
      fallbackOperation: "POST /query",
      redactFilterErrors: true,
    };

    expect(() =>
      applyPostResponseRowFilter(
        [{ svc: "alpha" }, { svc: "beta-foreign" }],
        "alpha",
        (r) => r.svc,
        specWithoutPostFilter,
      ),
    ).toThrow(/Missing required confinement\.postFilter policy/);

    // Unscoped account-level reads (boundValue === undefined) do not require post-filtering.
    expect(
      applyPostResponseRowFilter(
        [{ svc: "alpha" }, { svc: "beta-foreign" }],
        undefined,
        (r) => r.svc,
        specWithoutPostFilter,
      ),
    ).toEqual({
      rows: [{ svc: "alpha" }, { svc: "beta-foreign" }],
      droppedCount: 0,
      leakedValues: [],
      shouldDropCount: false,
    });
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

  it("withholds unlabelled aggregate and series points when a foreign Worker group is detected even without requireScopeGroup (#1398.4)", () => {
    const filtered = applyPostResponseAggregateFilter(
      [
        {
          aggregates: [
            { count: 109 },
            { groups: [{ key: "$metadata.level", value: "error" }], count: 5 },
            { groups: [{ key: "$metadata.service", value: "alpha" }], count: 10 },
          ],
          series: [
            {
              time: "2026-08-14T10:00:00Z",
              data: [
                { count: 109 },
                { groups: [{ key: "$metadata.service", value: "beta-foreign" }], count: 99 },
                { groups: [{ key: "$metadata.service", value: "alpha" }], count: 10 },
              ],
            },
          ],
        },
      ],
      "alpha",
      new Set(["$metadata.service"]),
      (k) => k,
    );

    expect(filtered.droppedCount).toBe(4);
    expect(filtered.calculations[0]?.aggregates).toEqual([
      { groups: [{ key: "$metadata.service", value: "alpha" }], count: 10 },
    ]);
    expect(filtered.calculations[0]?.series).toEqual([
      {
        time: "2026-08-14T10:00:00Z",
        data: [{ groups: [{ key: "$metadata.service", value: "alpha" }], count: 10 }],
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

  it("reads the compiled confinement.postFilter.rowField path directly and rejects prototype segments", () => {
    const customSpec: GatekeeperConfinementSpec = {
      scopeField: "nested.worker.name",
      boundParam: "workerName",
      tokenScopeCoarserThanBoundResource: true,
      filterUnreliable: false,
      filterBounds: { maxDepth: 2, maxNodes: 6 },
      fieldAliases: [],
      modePolicies: {},
      postFilter: {
        rowField: "nested.worker.name",
        logEvent: "custom.filter_ignored",
      },
      redactFilterErrors: false,
    };
    const rows = [
      { nested: { worker: { name: "alpha" } }, $metadata: { service: "wrong" } },
      { nested: { worker: { name: "beta" } }, $metadata: { service: "alpha" } },
    ];
    const filtered = applyPostResponseRowFilter(rows, "alpha", undefined, customSpec);
    expect(filtered).toEqual({
      rows: [rows[0]],
      droppedCount: 1,
      leakedValues: ["beta"],
      shouldDropCount: true,
    });
    expect(extractConfinementRowField({ $metadata: { service: "alpha" } }, "$metadata.service")).toBe("alpha");
    expect(extractConfinementRowField({ $metadata: { service: "alpha" } }, "__proto__.polluted")).toBeUndefined();
    expect(extractConfinementRowField({ $metadata: { service: "alpha" } }, "constructor.name")).toBeUndefined();
  });
});
