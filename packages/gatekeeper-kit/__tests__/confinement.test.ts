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
  validateFilterBounds,
} from "../src/confinement";
import type { GatekeeperConfinementSpec } from "../src/policy";

describe("confinement", () => {
  const spec: GatekeeperConfinementSpec = {
    scopeField: "$metadata.service",
    boundParam: "workerName",
    tokenScopeCoarserThanBoundResource: true,
    filterUnreliable: false,
    filterBounds: { maxDepth: 2, maxNodes: 6 },
    fieldAliases: [{ stripPrefix: "source." }],
    postFilter: { rowField: "$metadata.service", logEvent: "scope_filter_ignored" },
    modePolicies: {
      allowedViews: ["events", "invocations", "calculations"],
      traces: "reject-when-scoped",
      calculations: "filter-only-unverifiable",
    },
    redactFilterErrors: true,
  };

  it("enforces filter bounds, alias stripping, fallback routing, post-response row/aggregate filtering, mode policies, and error scrubbing", () => {
    const scoped = buildScopedFilters(
      "alpha",
      { kind: "filter", key: "source.status", operation: "eq", type: "number", value: 500 },
      spec,
    );
    expect(scoped).toHaveLength(2);
    expect(scoped[0]).toMatchObject({ key: "$metadata.service", value: "alpha" });
    expect(scoped[1]).toMatchObject({ key: "status", value: 500 });

    // Depth and node limits
    expect(() =>
      validateFilterBounds(
        {
          kind: "group",
          filterCombination: "and",
          filters: [
            {
              kind: "group",
              filterCombination: "or",
              filters: [
                { kind: "filter", key: "k", operation: "eq", type: "string", value: "v" },
              ],
            },
          ],
        },
        spec,
      ),
    ).toThrow(/nesting is too deep/i);

    expect(() =>
      validateFilterBounds(
        {
          kind: "group",
          filterCombination: "and",
          filters: Array.from({ length: 6 }, (_, i) => ({
            kind: "filter" as const,
            key: `k${i}`,
            operation: "eq",
            type: "string" as const,
            value: "v",
          })),
        },
        spec,
      ),
    ).toThrow(/too many conditions/i);

    expect(shouldUseConfinementFallback("alpha", true, spec)).toBe(true);
    expect(shouldUseConfinementFallback(undefined, true, spec)).toBe(true);
    expect(shouldUseConfinementFallback("alpha", false, spec)).toBe(true);
    expect(shouldUseConfinementFallback(undefined, false, spec)).toBe(false);
    expect(
      shouldUseConfinementFallback("alpha", false, {
        ...spec,
        filterUnreliable: true,
        fallbackOperation: "POST /query",
      }),
    ).toBe(true);

    const rowFiltered = applyPostResponseRowFilter(
      [{ svc: "alpha" }, { svc: "beta-foreign" }],
      "alpha",
      spec,
      (r) => r.svc,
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
    );
    expect(aggFiltered.droppedCount).toBe(2);
    expect(aggFiltered.foreignGroupDetected).toBe(true);
    expect(aggFiltered.calculations[0]?.aggregates).toHaveLength(1);
    expect(aggFiltered.calculations[0]?.series?.[0]?.data).toHaveLength(1);

    expect(() => assertConfinementModeAllowed("traces", "alpha", spec)).toThrow(/account-scoped/);
    expect(() => assertConfinementModeAllowed("trace-summaries", "alpha", spec)).toThrow(
      /account-scoped/,
    );
    expect(() => assertConfinementModeAllowed("agents", "alpha", spec)).toThrow(/account-scoped/);
    expect(() => assertConfinementModeAllowed("events", "alpha", spec)).not.toThrow();
    expect(() => assertConfinementModeAllowed("invocations", "alpha", spec)).not.toThrow();
    expect(() => assertConfinementModeAllowed("calculations", "alpha", spec)).not.toThrow();
    expect(() => assertConfinementModeAllowed("agents", undefined, spec)).not.toThrow();
    expect(() => assertConfinementModeAllowed("traces", undefined, spec)).not.toThrow();

    expect(shouldWithholdProviderErrorFromLogs(true, spec)).toBe(true);
    expect(shouldWithholdProviderErrorFromLogs(false, spec)).toBe(false);
  });

  it("fails closed when post-response row filtering is invoked without postFilter policy", () => {
    const specWithoutPostFilter: GatekeeperConfinementSpec = {
      scopeField: "$metadata.service",
      boundParam: "workerName",
      tokenScopeCoarserThanBoundResource: true,
      filterUnreliable: true,
      fallbackOperation: "POST /query",
    };
    expect(() =>
      applyPostResponseRowFilter(
        [{ svc: "alpha" }, { svc: "beta-foreign" }],
        "alpha",
        specWithoutPostFilter,
        (r) => r.svc,
      ),
    ).toThrow(/Missing required confinement\.postFilter/);

    expect(
      applyPostResponseRowFilter(
        [{ svc: "alpha" }, { svc: "beta-foreign" }],
        undefined,
        specWithoutPostFilter,
        (r) => r.svc,
      ),
    ).toEqual({
      rows: [{ svc: "alpha" }, { svc: "beta-foreign" }],
      droppedCount: 0,
      leakedValues: [],
      shouldDropCount: false,
    });
  });

  it("caps summarized filter field names at 64 characters and omits values", () => {
    const summary = summarizeConfinementFilter({
      kind: "filter",
      key: "k".repeat(5000),
      operation: "eq",
      type: "string",
      value: "secret-value",
    });
    expect(summary).toBe(`${"k".repeat(64)} eq`);
    expect(summary).not.toContain("secret-value");
  });

  it("withholds unlabelled aggregate totals and drops emptied series buckets", () => {
    const filtered = applyPostResponseAggregateFilter(
      [
        {
          aggregates: [
            { groups: [], count: 109 },
            { groups: [{ key: "$metadata.level", value: "error" }], count: 5 },
            { groups: [{ key: "$metadata.service", value: "alpha" }], count: 10 },
            { groups: [{ key: "$metadata.service", value: "beta-foreign" }], count: 9 },
          ],
          series: [
            {
              time: "2026-08-14T10:00:00Z",
              data: [{ groups: [{ key: "$metadata.service", value: "beta-foreign" }], count: 9 }],
            },
            {
              time: "2026-08-14T10:01:00Z",
              data: [
                { groups: [{ key: "$metadata.service", value: "alpha" }], count: 7 },
                { groups: [{ key: "$metadata.service", value: "beta-foreign" }], count: 3 },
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
      new Set(["$metadata.service", "service"]),
    );
    expect(filtered.foreignGroupDetected).toBe(true);
    expect(filtered.droppedCount).toBe(5);
    expect(filtered.calculations[0]?.aggregates).toEqual([
      { groups: [{ key: "$metadata.service", value: "alpha" }], count: 10 },
    ]);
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
    const leafWithExtras = {
      kind: "filter",
      key: "source.user_id",
      operation: "eq",
      type: "string",
      value: "other",
      extra: true,
    } as const;
    expect(normalizeFilterKeys(leafWithExtras, spec)).toEqual({
      kind: "filter",
      key: "user_id",
      operation: "eq",
      type: "string",
      value: "other",
    });
  });

  it("reads compiled postFilter.rowField directly and rejects prototype segments", () => {
    const customSpec: GatekeeperConfinementSpec = {
      scopeField: "nested.worker_name",
      boundParam: "workerName",
      tokenScopeCoarserThanBoundResource: true,
      filterUnreliable: false,
      postFilter: { rowField: "nested.worker_name", logEvent: "custom_filter_ignored" },
    };
    const rows = [
      { nested: { worker_name: "alpha" } },
      { nested: { worker_name: "wrong" } },
    ];
    expect(applyPostResponseRowFilter(rows, "alpha", customSpec)).toEqual({
      rows: [rows[0]],
      droppedCount: 1,
      leakedValues: ["wrong"],
      shouldDropCount: true,
    });
    expect(extractConfinementRowField({ $metadata: { service: "alpha" } }, "$metadata.service")).toBe(
      "alpha",
    );
    expect(
      extractConfinementRowField({ $metadata: { service: "alpha" } }, "__proto__.polluted"),
    ).toBeUndefined();
    expect(
      extractConfinementRowField({ $metadata: { service: "alpha" } }, "constructor"),
    ).toBeUndefined();
  });
});
