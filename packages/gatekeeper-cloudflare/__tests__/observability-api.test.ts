import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CloudflareObservabilityApi,
  deniesAccess,
  parseObservabilityTimeframe,
  resolveDiscoveryFallbackOperation,
  scopeObservabilityFilters,
  type ObservabilityFilter,
} from "../src/observability-api";
import type { GatekeeperConfinementSpec } from "@gadgets/gatekeeper-kit/policy";
import { CF_OPERATIONS } from "../src/metadata/generated/cf-catalog";
import { CloudflareObservabilityApiError } from "../src/observability-parse";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const TEST_NOW = new Date("2026-08-14T12:00:00Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(TEST_NOW);
});

afterEach(() => {
  vi.unstubAllGlobals();
  // `restoreMocks` is not enabled, so a `console` spy set up by one test would otherwise stay
  // installed and swallow the output of every test after it.
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("scopeObservabilityFilters", () => {
  it("passes account-wide filters through unchanged", () => {
    const filter: ObservabilityFilter = {
      kind: "filter",
      key: "$metadata.level",
      operation: "eq",
      type: "string",
      value: "error",
    };

    expect(scopeObservabilityFilters(undefined, filter)).toEqual([filter]);
  });

  it("adds an immutable Worker condition around caller OR filters", () => {
    const callerFilter: ObservabilityFilter = {
      kind: "group",
      filterCombination: "or",
      filters: [
        {
          kind: "filter",
          key: "$metadata.level",
          operation: "eq",
          type: "string",
          value: "error",
        },
        {
          kind: "filter",
          key: "$metadata.statusCode",
          operation: "gte",
          type: "number",
          value: 500,
        },
      ],
    };

    expect(scopeObservabilityFilters("api-worker", callerFilter)).toEqual([
      {
        kind: "filter",
        key: "$metadata.service",
        operation: "eq",
        type: "string",
        value: "api-worker",
      },
      callerFilter,
    ]);
  });


  it("rejects caller filters too deep to wrap safely", () => {
    const leaf: ObservabilityFilter = {
      kind: "filter",
      key: "$metadata.level",
      operation: "eq",
      type: "string",
      value: "error",
    };
    const depthThree: ObservabilityFilter = {
      kind: "group",
      filterCombination: "and",
      filters: [{
        kind: "group",
        filterCombination: "and",
        filters: [{
          kind: "group",
          filterCombination: "and",
          filters: [leaf],
        }],
      }],
    };

    expect(() => scopeObservabilityFilters("api-worker", depthThree))
      .toThrow("Filter nesting is too deep");
  });
});

describe("CloudflareObservabilityApi", () => {


  it("rejects timeframes longer than seven days before fetching", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.listEvents({
      timeframe: {
        from: new Date("2026-08-01T00:00:00Z"),
        to: new Date("2026-08-09T00:00:00Z"),
      },
    })).rejects.toThrow("seven days");
    expect(fetchSpy).not.toHaveBeenCalled();
  });





  it("rejects non-finite query statistics", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      '{"success":true,"result":{"statistics":{"elapsed":1e400,"rows_read":1,"bytes_read":10},' +
      '"events":{"events":[]}}}',
      { headers: { "content-type": "application/json" } },
    )));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.listEvents()).rejects.toMatchObject({ status: 502 });
  });



  it("rejects an oversized response before buffering it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", {
      headers: { "content-length": String(3 * 1024 * 1024) },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.listKeys()).rejects.toThrow("response is too large");
  });


  it("enforces the caller limit on direct listKeys and listValues responses", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/telemetry/keys")) {
        return Response.json({
          success: true,
          result: [
            { key: "$metadata.message", type: "string", lastSeenAt: 1 },
            { key: "$metadata.service", type: "string", lastSeenAt: 2 },
            { key: "$metadata.level", type: "string", lastSeenAt: 3 },
            { key: "$metadata.requestId", type: "string", lastSeenAt: 4 },
          ],
        });
      }
      return Response.json({
        success: true,
        result: [
          { key: "$metadata.service", type: "string", value: "w1", dataset: "cloudflare-workers" },
          { key: "$metadata.service", type: "string", value: "w2", dataset: "cloudflare-workers" },
          { key: "$metadata.service", type: "string", value: "w3", dataset: "cloudflare-workers" },
        ],
      });
    }));

    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);
    const keys = await api.listKeys({ limit: 2 });
    const values = await api.listValues("$metadata.service", "string", { limit: 2 });

    expect(keys).toHaveLength(2);
    expect(keys.map(k => k.key)).toEqual(["$metadata.message", "$metadata.service"]);
    expect(values).toHaveLength(2);
    expect(values.map(v => v.value)).toEqual(["w1", "w2"]);
  });

  it("filters foreign events from Worker-scoped invocations and cursors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 3, bytes_read: 30 },
        invocations: {
          mixed: [
            { dataset: "cloudflare-workers", timestamp: 1, source: { secret: "foreign" }, $metadata: { id: "foreign-cursor", service: "other-worker" } },
            { dataset: "cloudflare-workers", timestamp: 2, source: {}, $metadata: { id: "own-cursor", service: "api-worker" } },
          ],
          foreign: [
            { dataset: "cloudflare-workers", timestamp: 3, source: {}, $metadata: { id: "last-foreign", service: "other-worker" } },
          ],
        },
      },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    const page = await api.listInvocations();

    expect(page.invocations).toEqual([{
      requestId: "mixed",
      events: [expect.objectContaining({ $metadata: expect.objectContaining({ id: "own-cursor" }) })],
    }]);
    // The cursor is the provider's own position -- the oldest event it returned, foreign or not.
    // Deriving it from the surviving events instead would stall pagination the moment a page came
    // back entirely foreign: the cursor would be null and the caller would stop early, hiding its own
    // older events. An event id is an opaque position within one account the user already owns; the
    // log content is what must not cross the Worker scope, and none of it does.
    expect(page.nextCursor).toBe("foreign-cursor");
    expect(JSON.stringify(page.invocations)).not.toContain("foreign");
    expect(JSON.stringify(page.invocations)).not.toContain("other-worker");
  });

  it("rejects trace summaries for Worker-scoped bindings before fetching", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    await expect(api.listTraces()).rejects.toThrow("account-scoped");
    expect(fetchSpy).not.toHaveBeenCalled();
  });






  it("maps malformed successful JSON responses to a gateway error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not json", { status: 200 })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.listKeys()).rejects.toMatchObject({ status: 502 });
  });








  it("does not retry a status that is not retryable", async () => {
    const fetchSpy = vi.fn(async () => Response.json({ success: false }, { status: 403 }));
    vi.stubGlobal("fetch", fetchSpy);
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.listKeys()).rejects.toMatchObject({ status: 403 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });







  it("constrains a Worker-scoped calculation to that Worker", async () => {
    // An aggregate is the one read with no second line of defence: `#scopeEvents` can re-check
    // events after the fact, but a median or a `uniq` computed across services cannot be un-mixed.
    // So the injected `$metadata.service` filter is the *only* thing keeping a Worker binding's
    // aggregate from summarizing the whole account, and it is asserted here for that reason.
    let requestBody: { parameters: { filters: unknown[] } } | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      requestBody = JSON.parse(String(init?.body));
      return Response.json({
        success: true,
        result: {
          statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 10 },
          calculations: [{
            calculation: "count",
            aggregates: [{ value: 10, count: 5, interval: 2, sampleInterval: 4 }],
            series: [],
          }],
        },
      });
    }));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    await api.calculate({
      calculations: [{ operator: "count" }],
      filter: {
        kind: "filter", key: "$metadata.level", operation: "eq", type: "string", value: "error",
      },
    });

    // The Worker condition leads, and the caller's own filter cannot displace or reorder it.
    expect(requestBody?.parameters.filters).toEqual([
      expect.objectContaining({ key: "$metadata.service", operation: "eq", value: "api-worker" }),
      expect.objectContaining({ key: "$metadata.level", value: "error" }),
    ]);
  });


  it("drops foreign Worker groups from calculate() responses and logs confinement alarm", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 5, bytes_read: 50 },
        calculations: [{
          calculation: "count",
          aggregates: [
            { value: 3, count: 3, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "api-worker" }] },
            { value: 9, count: 9, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "foreign-worker" }] },
            { value: 4, count: 4, interval: 60, sampleInterval: 1, groups: [{ key: "$workers.scriptName", value: "foreign-alias" }] },
          ],
          series: [{
            time: "2026-08-14T11:00:00Z",
            data: [
              { value: 3, count: 3, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "api-worker" }] },
              { value: 9, count: 9, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "foreign-worker" }] },
            ],
          }],
        }],
      },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    const res = await api.calculate({
      calculations: [{ operator: "count" }],
      groupBys: [{ value: "$metadata.service", type: "string" }],
    });

    expect(res.calculations[0]?.aggregates).toEqual([
      { value: 3, count: 3, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "api-worker" }] },
    ]);
    expect(res.calculations[0]?.series[0]?.data).toEqual([
      { value: 3, count: 3, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "api-worker" }] },
    ]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toMatchObject({
      event: "observability.scope_filter.ignored",
      droppedEvents: 3,
    });
  });

  it("drops unlabelled aggregate totals and series points when explicitly grouped by $metadata.service", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 5, bytes_read: 50 },
        calculations: [{
          calculation: "count",
          aggregates: [
            { value: 3, count: 3, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "api-worker" }] },
            { value: 9, count: 9, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "foreign-worker" }] },
            { value: 12, count: 12, interval: 60, sampleInterval: 1 },
          ],
          series: [{
            time: "2026-08-14T11:00:00Z",
            data: [
              { value: 3, count: 3, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "api-worker" }] },
              { value: 12, count: 12, interval: 60, sampleInterval: 1 },
            ],
          }],
        }],
      },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");
    const res = await api.calculate({
      calculations: [{ operator: "count" }],
      groupBys: [{ value: "$metadata.service", type: "string" }],
    });
    expect(res.calculations[0]?.aggregates).toEqual([
      { value: 3, count: 3, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "api-worker" }] },
    ]);
    expect(res.calculations[0]?.series?.[0]?.data).toEqual([
      { value: 3, count: 3, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "api-worker" }] },
    ]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toMatchObject({
      event: "observability.scope_filter.ignored",
      droppedEvents: 3,
    });
  });

  it("withholds unlabelled totals and series points once a foreign Worker group appears in an ungrouped calculation (#1398.4)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 10, bytes_read: 100 },
        calculations: [
          {
            calculation: "count",
            aggregates: [
              { value: 12, count: 12, interval: 60, sampleInterval: 1 },
              { value: 3, count: 3, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "api-worker" }] },
            ],
            series: [
              {
                time: "2026-08-14T11:00:00Z",
                data: [
                  { value: 12, count: 12, interval: 60, sampleInterval: 1 },
                  { value: 9, count: 9, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "foreign-worker" }] },
                  { value: 3, count: 3, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "api-worker" }] },
                ],
              },
            ],
          },
        ],
      },
    })));

    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");
    const res = await api.calculate({
      calculations: [{ operator: "count" }],
    });

    expect(res.calculations[0]?.aggregates).toEqual([
      { value: 3, count: 3, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "api-worker" }] },
    ]);
    expect(res.calculations[0]?.series?.[0]?.data).toEqual([
      { value: 3, count: 3, interval: 60, sampleInterval: 1, groups: [{ key: "$metadata.service", value: "api-worker" }] },
    ]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toMatchObject({
      event: "observability.scope_filter.ignored",
      droppedEvents: 3,
    });
  });








  it("paginates trace events to a bounded result", async () => {
    let page = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      page++;
      const count = page === 1 ? 100 : 1;
      return Response.json({
        success: true,
        result: {
          statistics: { elapsed: 0.01, rows_read: count, bytes_read: count * 10 },
          events: {
            count: 101,
            events: Array.from({ length: count }, (_, index) => ({
              dataset: "cloudflare-workers",
              timestamp: index,
              source: {},
              $metadata: { id: `event-${page}-${index}`, service: "api-worker" },
            })),
          },
        },
      });
    }));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    const trace = await api.getTrace("trace-id");

    expect(trace.events).toHaveLength(101);
    expect(trace.count).toBe(101);
    expect(trace.truncated).toBe(false);
    expect(page).toBe(2);
  });



});

describe("indexed field names", () => {
  // Cloudflare indexes a caller's structured log fields under their bare name and only nests them
  // beneath `source` when returning them: `logger.warn(msg, {event: "x"})` is queried as `event`.
  // Confirmed two ways against the live API -- `/telemetry/keys` reports `event`/`component`/`level`
  // and no `source.*` key at all -- and by the docs' "Logging structured JSON objects" table, where
  // `console.log({user_id: 123})` is filterable as `user_id`.
  //
  // This is a regression guard for a real failure: discovery reported `source.event`, an agent
  // filtered on exactly what it had discovered, and the provider accepted the unknown key, matched
  // nothing, and returned an empty page with no error -- after scanning the full timeframe.
  const eventWithLogFields = {
    dataset: "cloudflare-workers",
    timestamp: 1,
    source: {
      level: "warn",
      component: "workshop.server",
      event: "user_do.reset.surfaced",
      exception: { name: "Error" },
    },
    $metadata: { id: "e1", service: "api-worker", level: "warn" },
  };

  function stubEvents(): { bodies: unknown[] } {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        success: true,
        result: {
          statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 10 },
          events: { count: 1, events: [eventWithLogFields] },
        },
      });
    }));
    return { bodies };
  }





  it("rewrites a caller filter's envelope paths before sending them", async () => {
    const { bodies } = stubEvents();
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    await api.listEvents({
      filter: {
        kind: "group",
        filterCombination: "and",
        filters: [
          { kind: "filter", key: "source.event", operation: "eq", type: "string", value: "x" },
          { kind: "filter", key: "$metadata.level", operation: "eq", type: "string", value: "warn" },
        ],
      },
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      parameters: {
        filters: [
          // The binding's own scope condition is never rewritten.
          { key: "$metadata.service", operation: "eq", value: "api-worker" },
          {
            kind: "group",
            filters: [
              { key: "event", operation: "eq", value: "x" },
              { key: "$metadata.level", operation: "eq", value: "warn" },
            ],
          },
        ],
      },
    });
  });



  describe("timeframe input coercion", () => {
    it("accepts ISO-8601 strings and Unix epoch milliseconds across query methods", async () => {
      const bodies: Array<Record<string, unknown>> = [];
      vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({
          success: true,
          result: {
            statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 10 },
            events: { count: 0, events: [] },
          },
        });
      }));

      const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);
      await api.listEvents({
        timeframe: {
          from: "2026-08-14T10:00:00Z",
          to: "2026-08-14T11:30:00.000Z",
        },
      });
      await api.listEvents({
        timeframe: {
          from: Date.parse("2026-08-14T09:00:00Z"),
          to: Date.parse("2026-08-14T12:00:00Z"),
        },
      });

      expect(bodies[0]?.timeframe).toEqual({
        from: Date.parse("2026-08-14T10:00:00Z"),
        to: Date.parse("2026-08-14T11:30:00.000Z"),
      });
      expect(bodies[1]?.timeframe).toEqual({
        from: Date.parse("2026-08-14T09:00:00Z"),
        to: Date.parse("2026-08-14T12:00:00Z"),
      });
    });

    it("rejects malformed timestamp strings, raw digit strings, non-finite, fractional, and out-of-range numbers (#1398.5)", () => {
      expect(() =>
        parseObservabilityTimeframe({
          from: "not-a-timestamp",
          to: "2026-08-14T12:00:00Z",
        }),
      ).toThrow(/valid dates/i);
      expect(() =>
        parseObservabilityTimeframe({
          from: "1786705200000",
          to: "2026-08-14T12:00:00Z",
        }),
      ).toThrow(/valid dates/i);
      expect(() =>
        parseObservabilityTimeframe({
          from: Number.NaN,
          to: TEST_NOW,
        }),
      ).toThrow(/valid dates/i);
      expect(() =>
        parseObservabilityTimeframe({
          from: TEST_NOW.getTime() - 60_000.5,
          to: TEST_NOW,
        }),
      ).toThrow(/valid dates/i);
      expect(() =>
        parseObservabilityTimeframe({
          from: -1,
          to: TEST_NOW,
        }),
      ).toThrow(/valid dates/i);
      expect(() =>
        parseObservabilityTimeframe({
          from: TEST_NOW,
          to: 253_402_300_800_000,
        }),
      ).toThrow(/valid dates/i);
    });

  });
});

describe("account-wide telemetry access probe", () => {

  const failures = [
    { name: "5xx", status: 500, respond: () => new Response(null, { status: 500 }) },
    {
      name: "429",
      status: 429,
      respond: () => new Response(null, { status: 429, headers: { "Retry-After": "30" } }),
    },
    {
      name: "network error",
      status: 502,
      respond: () => {
        throw new TypeError("unreachable");
      },
    },
    {
      name: "timeout",
      status: 504,
      respond: () => {
        throw new DOMException("timeout", "TimeoutError");
      },
    },
    {
      name: "non-array result",
      status: 502,
      respond: () => Response.json({ success: true, result: {} }),
    },
    {
      name: "unsuccessful envelope",
      status: 200,
      respond: () => Response.json({ success: false, errors: [{ code: 10000, message: "nope" }] }),
    },
  ] as const;

  describe.each(["domains", "keys"] as const)("failure at %s", (endpoint) => {
    it.each(failures)("throws on $name", async ({ status, respond }) => {
      const api = new CloudflareObservabilityApi(async () => "observer-token", ACCOUNT_ID);
      const accountBase = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}`;
      const fetcher = vi.fn(async (url: string) =>
        url.endsWith(endpoint === "domains" ? "/workers/domains" : "/telemetry/keys")
          ? respond()
          : Response.json({ success: true, result: [] }),
      );
      vi.stubGlobal("fetch", fetcher);

      const assertion = expect(api.assertAccountTelemetryAccess()).rejects.toMatchObject({
        status,
      });
      await vi.runAllTimersAsync();
      await assertion;
      if (endpoint === "domains") {
        expect(fetcher.mock.calls.every(([url]) => url === `${accountBase}/workers/domains`)).toBe(true);
      }
    });
  });

  it("treats HTTP 403 with Cloudflare rate-limit code 971 as indeterminate instead of access denial (#1398.2)", async () => {
    const rateLimited403 = new CloudflareObservabilityApiError(
      403,
      "Cloudflare Workers Observability failed with HTTP 403 (codes: 971)",
      [971],
      true,
    );
    expect(deniesAccess(rateLimited403)).toBe(false);

    const denied403 = new CloudflareObservabilityApiError(
      403,
      "Cloudflare Workers Observability failed with HTTP 403 (codes: 10000)",
      [10000],
      true,
    );
    expect(deniesAccess(denied403)).toBe(true);
    // Structured HTTP 400/403/404 carrying routing error codes (7000/7003) are indeterminate and
    // must never be cached as access denials (1398-B1, 1398-P6-1).
    for (const status of [400, 403, 404]) {
      for (const code of [7000, 7003]) {
        const routingErr = new CloudflareObservabilityApiError(
          status,
          `Cloudflare Workers Observability API request failed with status ${status} (codes: ${code}).`,
          [code],
          true,
        );
        expect(deniesAccess(routingErr)).toBe(false);
      }
    }
    // Nested routing error codes inside error_chain under a generic wrapper code (e.g. 10000 ->
    // 7003) must also stay indeterminate rather than poisoning the observer denial cache (1398-P7-1).
    const nestedRoutingClient = new CloudflareObservabilityApi(
      async () => "observer-token",
      ACCOUNT_ID,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              success: false,
              errors: [
                {
                  code: 10000,
                  message: "Authentication error",
                  error_chain: [{ code: 7003, message: "Could not route to endpoint" }],
                },
              ],
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    let nestedRoutingErr: unknown;
    try {
      await nestedRoutingClient.assertAccountTelemetryAccess();
    } catch (err) {
      nestedRoutingErr = err;
    }
    expect(nestedRoutingErr).toBeInstanceOf(CloudflareObservabilityApiError);
    expect(deniesAccess(nestedRoutingErr)).toBe(false);
    // Expired/rejected credentials (401 authentication_failed) are indeterminate for observer checks (1396-P6-3).
    const authFailed401 = new CloudflareObservabilityApiError(
      401,
      "Cloudflare Workers Observability API request failed with status 401 (codes: 10000).",
      [10000],
      true,
    );
    expect(deniesAccess(authFailed401)).toBe(false);
    // HTTP 400 with an explicit provider permission code still counts as denial.
    const explicitPermission400 = new CloudflareObservabilityApiError(
      400,
      "Cloudflare Workers Observability API request failed with status 400 (codes: 9109).",
      [9109],
      true,
    );
    expect(deniesAccess(explicitPermission400)).toBe(true);
    const nonProvider401 = new CloudflareObservabilityApiError(
      401,
      "Cloudflare API request failed with status 401: invalid JSON response.",
    );
    expect(deniesAccess(nonProvider401)).toBe(false);

    const rateLimited401 = new CloudflareObservabilityApiError(
      401,
      "Cloudflare Workers Observability failed with HTTP 401 (codes: 971)",
      [971],
      true,
    );
    expect(deniesAccess(rateLimited401)).toBe(false);
  });

  it("does not force-refresh or treat non-JSON/message-only/rate-limited HTTP 401 as an access denial", async () => {
    for (const respond of [
      () => new Response("<html>WAF 401</html>", { status: 401 }),
      () => Response.json({ error: "proxy auth required" }, { status: 401 }),
      () => Response.json({ success: false, errors: [] }, { status: 401 }),
      () =>
        Response.json(
          { success: false, errors: [{ message: "gateway auth failed without numeric code" }] },
          { status: 401 },
        ),
      () =>
        Response.json(
          { success: false, errors: [{ code: 971, message: "Rate limit exceeded" }] },
          { status: 401 },
        ),
    ]) {
      const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
      vi.stubGlobal("fetch", vi.fn(async () => respond()));
      const api = new CloudflareObservabilityApi(async (opts) => {
        tokenCalls.push(opts);
        return "tok-1";
      }, ACCOUNT_ID);
      const err = await api.listKeys().catch((e) => e);
      expect(err).toBeInstanceOf(CloudflareObservabilityApiError);
      expect(deniesAccess(err)).toBe(false);
      expect(tokenCalls).toEqual([{ forceRefresh: false }]);
    }
  });

  it("refreshes once on documented Workers Observability code-less Unauthorized 401 envelopes on observability endpoints and on numeric 401s on /workers/domains (1398-P14-2, 1398-P26-1)", async () => {
    for (const [run, first401Body, failOnCall, expectedCalls, expectedTokenCalls] of [
      [
        (api: CloudflareObservabilityApi) => api.assertAccountTelemetryAccess(),
        {
          success: false,
          errors: [{ code: 10000, message: "Authentication error" }],
        },
        1,
        3,
        [
          { forceRefresh: false },
          { forceRefresh: true, staleToken: "stale-token" },
          { forceRefresh: false },
        ],
      ],
      [
        (api: CloudflareObservabilityApi) => api.assertAccountTelemetryAccess(),
        {
          success: false,
          errors: [{ message: "Unauthorized", detail: "Token expired" }],
          messages: [{ message: "Unauthorized" }],
        },
        2,
        3,
        [
          { forceRefresh: false },
          { forceRefresh: false },
          { forceRefresh: true, staleToken: "stale-token" },
        ],
      ],
      [
        (api: CloudflareObservabilityApi) => api.listKeys(),
        {
          success: false,
          errors: [{ message: "Unauthorized", detail: "Token expired" }],
          messages: [{ message: "Unauthorized" }],
        },
        1,
        2,
        [
          { forceRefresh: false },
          { forceRefresh: true, staleToken: "stale-token" },
        ],
      ],
    ] as const) {
      let calls = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          calls++;
          if (calls === failOnCall) {
            return Response.json(first401Body, { status: 401 });
          }
          return Response.json({ success: true, result: [] });
        }),
      );
      const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
      const api = new CloudflareObservabilityApi(async (opts) => {
        tokenCalls.push(opts);
        return opts?.forceRefresh ? "fresh-token" : "stale-token";
      }, ACCOUNT_ID);
      await run(api);
      expect(calls).toBe(expectedCalls);
      expect(tokenCalls).toEqual(expectedTokenCalls);
    }

    // Code-less 401 envelopes are only documented on /workers/observability/*, not /workers/domains.
    const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          {
            success: false,
            errors: [{ message: "Unauthorized", detail: "Proxy error" }],
            messages: [{ message: "Unauthorized" }],
          },
          { status: 401 },
        ),
      ),
    );
    const api = new CloudflareObservabilityApi(async (opts) => {
      tokenCalls.push(opts);
      return opts?.forceRefresh ? "fresh-token" : "stale-token";
    }, ACCOUNT_ID);
    await expect(api.assertAccountTelemetryAccess()).rejects.toMatchObject({ status: 401 });
    expect(tokenCalls).toEqual([{ forceRefresh: false }]);
  });




  it("treats HTTP 401/403 (9109 / 10023) as confirmed permission refusal without refreshing while keeping exact-code HTTP 401 (10000) indeterminate (#1398.2, #1396-P12-1)", async () => {
    for (const status of [403, 401]) {
      for (const code of [9109, 10023]) {
        const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
        vi.stubGlobal(
          "fetch",
          vi.fn(async () =>
            Response.json(
              {
                success: false,
                errors: [{ code, message: "Unauthorized to access requested resource" }],
              },
              { status },
            ),
          ),
        );
        const api = new CloudflareObservabilityApi(async (opts) => {
          tokenCalls.push(opts);
          return "tok-1";
        }, ACCOUNT_ID);
        const err = await api.listKeys().catch((e) => e);
        expect(err).toBeInstanceOf(CloudflareObservabilityApiError);
        expect(deniesAccess(err)).toBe(true);
        expect(tokenCalls).toEqual([{ forceRefresh: false }]);
      }
    }

    // Exact-code HTTP 401 auth failure (10000) stays indeterminate and refreshes once.
    const tokenCalls401: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
          { status: 401 },
        ),
      ),
    );
    const api401 = new CloudflareObservabilityApi(async (opts) => {
      tokenCalls401.push(opts);
      return opts?.forceRefresh ? "tok-2" : "tok-1";
    }, ACCOUNT_ID);
    const err401 = await api401.listKeys().catch((e) => e);
    expect(err401).toBeInstanceOf(CloudflareObservabilityApiError);
    expect(deniesAccess(err401)).toBe(false);
    expect(tokenCalls401).toEqual([
      { forceRefresh: false },
      { forceRefresh: true, staleToken: "tok-1" },
    ]);
  });




  it("sets redirect: 'manual' on observability requests and observer probes so redirects are never followed (1398-P5-2)", async () => {
    const seenRedirects: Array<string | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        seenRedirects.push(init?.redirect);
        return new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example/leak" },
        });
      }),
    );

    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);
    await expect(api.assertAccountTelemetryAccess()).rejects.toThrow(/302/);
    expect(seenRedirects).toEqual(["manual"]);
  });

  it("fails fast on 429 when X-RateLimit-Reset exceeds retry budget and propagates retryAfterSeconds", async () => {
    const futureResetEpoch = Math.floor(Date.now() / 1000) + 60;
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ success: false, errors: [{ code: 971, message: "Rate limited" }] }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "x-ratelimit-reset": String(futureResetEpoch),
            },
          },
        ),
    );
    vi.stubGlobal("fetch", fetcher);

    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);
    const err = await api.listKeys().catch((e) => e);
    expect(err).toBeInstanceOf(CloudflareObservabilityApiError);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((err as CloudflareObservabilityApiError).classification?.kind).toBe("rate_limited");
    expect((err as CloudflareObservabilityApiError).classification?.retryAfterSeconds).toBeGreaterThanOrEqual(58);
    expect((err as CloudflareObservabilityApiError).classification?.retryAfterSeconds).toBeLessThanOrEqual(61);
  });

  it("rejects malformed /workers/domains entries before admitting an account-wide observer", async () => {
    const malformedPayloads = [
      [null],
      [{ id: "dom-1" }],
      [{ id: "dom-1", hostname: "", service: "api", zone_id: "z1", zone_name: "example.com" }],
      [{ id: "dom-1", hostname: "a.example.com", service: "api", zone_id: "z1", zone_name: "example.com", enabled: "yes" }],
    ];
    for (const result of malformedPayloads) {
      const api = new CloudflareObservabilityApi(async () => "observer-token", ACCOUNT_ID);
      const fetcher = vi.fn(async (url: string) =>
        url.endsWith("/workers/domains")
          ? Response.json({ success: true, result })
          : Response.json({ success: true, result: [] }),
      );
      vi.stubGlobal("fetch", fetcher);

      const assertion = expect(api.assertAccountTelemetryAccess()).rejects.toMatchObject({
        status: 502,
      });
      await vi.runAllTimersAsync();
      await assertion;
      expect(fetcher.mock.calls.every(([url]) => url.endsWith("/workers/domains"))).toBe(true);
    }

    // Valid documented domain entry passes alongside /telemetry/keys.
    const api = new CloudflareObservabilityApi(async () => "observer-token", ACCOUNT_ID);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/workers/domains")
          ? Response.json({
              success: true,
              result: [
                {
                  id: "dbe10b4bc17c295377eabd600e1787fd",
                  hostname: "app.example.com",
                  service: "my-worker",
                  zone_id: "593c9c94de529bbbfaac7c53ced0447d",
                  zone_name: "example.com",
                  environment: "production",
                  enabled: true,
                },
              ],
            })
          : Response.json({ success: true, result: [] }),
      ),
    );
    await expect(api.assertAccountTelemetryAccess()).resolves.toBeUndefined();
  });

  it("enforces that declared discovery confinement.fallbackOperation matches the query fallback route", () => {
    const badConfinement: GatekeeperConfinementSpec = {
      scopeField: "$metadata.service",
      boundParam: "workerName",
      tokenScopeCoarserThanBoundResource: true,
      filterUnreliable: true,
      fallbackOperation: "POST /accounts/{account_id}/workers/observability/telemetry/other",
      filterBounds: { maxDepth: 3, maxNodes: 100 },
      fieldAliases: [],
      modePolicies: {},
      redactFilterErrors: true,
    };
    expect(() => resolveDiscoveryFallbackOperation(badConfinement)).toThrow(
      /Unsupported confinement\.fallbackOperation/,
    );
  });

  it("keeps code-less telemetry 404 and chained rate-limit/routing 403 indeterminate while preserving clean telemetry 403 denial", async () => {
    const api = new CloudflareObservabilityApi(async () => "observer-token", ACCOUNT_ID);

    // Clean documented code-less HTTP 403 on /telemetry/keys matches the shared classifier's telemetry-envelope rule.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          {
            success: false,
            errors: [{ message: "Forbidden" }],
            messages: [{ message: "Forbidden" }],
          },
          { status: 403 },
        ),
      ),
    );
    const cleanForbiddenErr = await api.listKeys().catch((e) => e);
    expect(cleanForbiddenErr).toBeInstanceOf(CloudflareObservabilityApiError);
    expect(cleanForbiddenErr.classification?.observerIndeterminate).toBe(false);
    expect(deniesAccess(cleanForbiddenErr)).toBe(true);

    // Chained rate-limit/routing errors and code-less HTTP 404 must remain indeterminate (never cached as denials).
    for (const [status, body] of [
      [
        403,
        {
          success: false,
          errors: [{ message: "Forbidden", error_chain: [{ code: 971 }] }],
          messages: [{ message: "Forbidden" }],
        },
      ],
      [
        403,
        {
          success: false,
          errors: [{ message: "Forbidden", error_chain: [{ code: 7003 }] }],
          messages: [{ message: "Forbidden" }],
        },
      ],
      [
        404,
        {
          success: false,
          errors: [{ message: "Not found" }],
          messages: [{ message: "Not found" }],
        },
      ],
    ] as const) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json(body, { status })),
      );
      const err = await api.listKeys().catch((e) => e);
      expect(err).toBeInstanceOf(CloudflareObservabilityApiError);
      expect(err.classification?.observerIndeterminate).toBe(true);
      expect(deniesAccess(err)).toBe(false);
    }
  });

  it("applies compiled responseProjection omitFields at the observability API boundary (Pass 9 Finding 1)", async () => {
    const queryKey = "POST /accounts/{account_id}/workers/observability/telemetry/query";
    const op = CF_OPERATIONS[queryKey] as { responseProjection?: { readonly omitFields: readonly string[] } };
    const originalProjection = op.responseProjection;
    const api = new CloudflareObservabilityApi(async () => "observer-token", ACCOUNT_ID);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          success: true,
          errors: [],
          messages: [],
          result: {
            statistics: { elapsed: 1, rows_read: 1, bytes_read: 1 },
            events: {
              count: 1,
              events: [
                {
                  dataset: "cloudflare-workers",
                  timestamp: 1700000000000,
                  $metadata: { id: "evt-1" },
                  source: { keep: "visible", secret_field: "redacted-by-projection" },
                },
              ],
            },
          },
        }),
      ),
    );
    try {
      op.responseProjection = { omitFields: ["result.events.events[].source.secret_field"] };
      const page = await api.listEvents();
      expect(page.events).toHaveLength(1);
      expect(page.events[0]?.source).toEqual({ keep: "visible" });
      expect(page.events[0]?.source).not.toHaveProperty("secret_field");

      op.responseProjection = { omitFields: ["result"] };
      await expect(api.listEvents()).rejects.toThrow(/invalid/i);
    } finally {
      if (originalProjection === undefined) {
        delete op.responseProjection;
      } else {
        op.responseProjection = originalProjection;
      }
    }
  });
});
