import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CloudflareObservabilityApi,
  deniesAccess,
  observabilityFieldKey,
  parseObservabilityTimeframe,
  scopeObservabilityFilters,
  type ObservabilityFilter,
} from "../src/observability-api";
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

  it("still constrains a caller-supplied service filter", () => {
    const callerFilter: ObservabilityFilter = {
      kind: "filter",
      key: "$metadata.service",
      operation: "neq",
      type: "string",
      value: "api-worker",
    };

    expect(scopeObservabilityFilters("api-worker", callerFilter)).toEqual([
      expect.objectContaining({
        key: "$metadata.service",
        operation: "eq",
        value: "api-worker",
      }),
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
  it("serializes a scoped events query with an outer AND", async () => {
    let requestUrl = "";
    let requestBody: unknown;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requestUrl = String(input);
      requestBody = JSON.parse(String(init?.body));
      return Response.json({
        success: true,
        result: {
          statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 10 },
          events: { count: 1, events: [] },
        },
      });
    }));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");
    const from = new Date("2026-08-14T09:00:00Z");
    const to = new Date("2026-08-14T10:00:00Z");

    await api.listEvents({
      timeframe: { from, to },
      filter: {
        kind: "group",
        filterCombination: "or",
        filters: [
          { kind: "filter", key: "$metadata.level", operation: "eq", type: "string", value: "error" },
          { kind: "filter", key: "$metadata.statusCode", operation: "gte", type: "number", value: 500 },
        ],
      },
    });

    expect(requestUrl).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/observability/telemetry/query`,
    );
    expect(requestBody).toMatchObject({
      view: "events",
      dry: true,
      timeframe: { from: from.valueOf(), to: to.valueOf() },
      parameters: {
        datasets: ["cloudflare-workers"],
        filterCombination: "and",
        filters: [
          { key: "$metadata.service", operation: "eq", value: "api-worker" },
          { kind: "group", filterCombination: "or" },
        ],
      },
    });
  });

  it("loads trace detail through the events view without weakening Worker scope", async () => {
    let requestBody: { parameters: { filters: unknown[] } } | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      requestBody = JSON.parse(String(init?.body)) as typeof requestBody;
      return Response.json({
        success: true,
        result: {
          statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 10 },
          events: { count: 1, events: [{
            dataset: "cloudflare-workers", timestamp: 1, source: {},
            $metadata: { id: "event", service: "api-worker" },
          }] },
        },
      });
    }));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    const trace = await api.getTrace("trace-id", {
      timeframe: {
        from: new Date("2026-08-14T09:00:00Z"),
        to: new Date("2026-08-14T10:00:00Z"),
      },
    });

    expect(trace.traceId).toBe("trace-id");
    expect(trace.events).toHaveLength(1);
    expect(requestBody?.parameters.filters).toEqual([
      expect.objectContaining({ key: "$metadata.service", value: "api-worker" }),
      expect.objectContaining({ key: "$metadata.traceId", value: "trace-id" }),
    ]);
  });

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

  it("rejects timeframes entirely outside retention before fetching", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.listEvents({
      timeframe: {
        from: new Date("2026-08-01T00:00:00Z"),
        to: new Date("2026-08-02T00:00:00Z"),
      },
    })).rejects.toThrow("retention");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not fetch after credentials expire", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const api = new CloudflareObservabilityApi(async () => null, ACCOUNT_ID);

    await expect(api.listKeys()).rejects.toMatchObject({ status: 401 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects malformed successful envelopes with a typed error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, result: null })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    const error = await api.listEvents().catch(caught => caught);
    expect(error).toMatchObject({ status: 502 });
    expect(String(error)).toContain("invalid Workers Observability response");
  });

  it("rejects malformed view payloads with a typed error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 10 },
        events: { events: "not-an-array" },
      },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.listEvents()).rejects.toMatchObject({ status: 502 });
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

  it("retries one request timeout before failing", async () => {
    const timeout = new Error("timed out");
    timeout.name = "TimeoutError";
    const fetchSpy = vi.fn().mockRejectedValue(timeout);
    vi.stubGlobal("fetch", fetchSpy);
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    const expectation = expect(api.listKeys()).rejects.toMatchObject({ status: 504 });
    await vi.advanceTimersByTimeAsync(250);

    await expectation;
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("retries a timeout while reading the response body", async () => {
    const timeout = new Error("timed out while reading");
    timeout.name = "TimeoutError";
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(new Response(new ReadableStream({
        pull(controller) { controller.error(timeout); },
      })))
      .mockResolvedValueOnce(Response.json({ success: true, result: [] }));
    vi.stubGlobal("fetch", fetchSpy);
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    const expectation = expect(api.listKeys()).resolves.toEqual([]);
    await vi.advanceTimersByTimeAsync(250);

    await expectation;
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("rejects an oversized response before buffering it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", {
      headers: { "content-length": String(3 * 1024 * 1024) },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.listKeys()).rejects.toThrow("response is too large");
  });

  it("answers a constrained discovery call from a filtered events sample", async () => {
    // The provider's `keys` and `values` endpoints ignore the `filters` array entirely -- verified
    // against a live account -- so a Worker-scoped binding cannot use them: they would answer with
    // every field name and value in the whole account. Discovery is instead derived from an events
    // query, which does honour filters.
    const bodies: unknown[] = [];
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      urls.push(String(input));
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        success: true,
        result: {
          statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 10 },
          events: {
            count: 1,
            events: [{
              dataset: "cloudflare-workers",
              timestamp: 1,
              source: { route: "/health" },
              $metadata: { id: "e1", service: "api-worker", level: "info" },
            }],
          },
        },
      });
    }));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");
    const timeframe = {
      from: new Date("2026-08-14T09:00:00Z"),
      to: new Date("2026-08-14T10:00:00Z"),
    };

    const keys = await api.listKeys({ timeframe });
    const values = await api.listValues("$metadata.service", "string", { timeframe });

    // Both reads are events queries carrying the binding's scope filter, not `keys`/`values` calls.
    expect(urls).toEqual([
      expect.stringContaining("/telemetry/query"),
      expect.stringContaining("/telemetry/query"),
    ]);
    for (const body of bodies) {
      expect(body).toMatchObject({
        view: "events",
        timeframe: { from: timeframe.from.valueOf(), to: timeframe.to.valueOf() },
        parameters: {
          filters: [{ key: "$metadata.service", operation: "eq", value: "api-worker" }],
        },
      });
    }

    // The field names come from walking the sampled events, so only this Worker's fields appear --
    // reported under the name each field is *indexed* under, which for the caller's own log payload
    // is the bare name rather than the `source.` path the event envelope returns it at.
    expect(keys).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "$metadata.service", type: "string" }),
      expect.objectContaining({ key: "route", type: "string" }),
    ]));
    expect(keys.map(entry => entry.key)).not.toContain("source.route");
    expect(values).toEqual([expect.objectContaining({ value: "api-worker" })]);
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

  it("drops foreign events returned by a Worker-scoped trace query", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 2, bytes_read: 20 },
        events: { count: 2, events: [
          { dataset: "cloudflare-workers", timestamp: 1, source: {}, $metadata: { id: "own", service: "api-worker" } },
          { dataset: "cloudflare-workers", timestamp: 2, source: { secret: "foreign" }, $metadata: { id: "foreign", service: "other-worker" } },
        ] },
      },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    const trace = await api.getTrace("trace-id");

    expect(trace.events).toHaveLength(1);
    expect(trace.events[0].$metadata.id).toBe("own");
    expect(JSON.stringify(trace)).not.toContain("foreign");
  });

  it("withholds the provider count when it demonstrably ignored the scope filter", async () => {
    // A foreign event proves the filter was not applied, which makes the provider's count a count of
    // the whole account's matching telemetry -- the volume a Worker binding must not learn. The
    // events are still returned, because those we filtered ourselves.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 9000, bytes_read: 90000 },
        events: { count: 5000, events: [
          { dataset: "cloudflare-workers", timestamp: 1, source: {}, $metadata: { id: "own", service: "api-worker" } },
          { dataset: "cloudflare-workers", timestamp: 2, source: {}, $metadata: { id: "foreign", service: "other-worker" } },
        ] },
      },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    const page = await api.listEvents();

    expect(page.events).toHaveLength(1);
    expect(page.count).toBeUndefined();
    // The cursor comes from the provider's own last event even though we dropped it: deriving it
    // from the survivors would end pagination early whenever a page's tail was foreign, hiding the
    // caller's own older events. An event id is an opaque position, not log content.
    expect(page.nextCursor).toBe("foreign");
    // Kept deliberately: it describes what our query cost, not how much telemetry matched it.
    expect(page.statistics.rowsRead).toBe(9000);
  });

  it("reports the provider count when the scope filter was honoured", async () => {
    // The counterpart to the test above: withholding the count whenever a Worker binding is in play
    // would lose a genuinely useful figure on the normal path.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 10 },
        events: { count: 42, events: [
          { dataset: "cloudflare-workers", timestamp: 1, source: {}, $metadata: { id: "own", service: "api-worker" } },
        ] },
      },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    expect((await api.listEvents()).count).toBe(42);
  });

  it("keeps reporting the provider count for an account-scoped binding", async () => {
    // No Worker scope means no filter to ignore, so there is nothing to distrust.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 2, bytes_read: 20 },
        events: { count: 7, events: [
          { dataset: "cloudflare-workers", timestamp: 1, source: {}, $metadata: { id: "a", service: "one" } },
          { dataset: "cloudflare-workers", timestamp: 2, source: {}, $metadata: { id: "b", service: "two" } },
        ] },
      },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    const page = await api.listEvents();

    expect(page.events).toHaveLength(2);
    expect(page.count).toBe(7);
  });

  it("turns non-JSON provider failures into body-safe typed errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>secret upstream page</html>", {
      status: 502,
      headers: { "content-type": "text/html", "retry-after": "0" },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    const error = await api.listKeys().catch(caught => caught);

    expect(error).toMatchObject({ status: 502 });
    expect(String(error)).toContain("status 502");
    expect(String(error)).not.toContain("secret upstream page");
  });

  it("maps malformed successful JSON responses to a gateway error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not json", { status: 200 })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.listKeys()).rejects.toMatchObject({ status: 502 });
  });

  it("returns a gatekeeper-authored error without exposing provider prose or arbitrary response fields", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: false,
      errors: [{ message: "first" }, { message: "second" }],
      debug: "secret",
    }, { status: 400 })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    const error = await api.listKeys().catch(caught => caught);
    expect(error).toBeInstanceOf(CloudflareObservabilityApiError);
    expect(error.message).toBe("Cloudflare Workers Observability API request failed with status 400.");
    expect(String(error)).not.toContain("first");
    expect(String(error)).not.toContain("second");
    expect(String(error)).not.toContain("secret");
  });

  it("carries the provider's numeric error codes without returning or logging provider prose", async () => {
    // Provider messages can echo caller-supplied filter values across truncation boundaries,
    // short strings, or encoded variants. Surface only the HTTP status and safe numeric codes.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: false,
      errors: [
        { code: 7003, message: "Could not route to /accounts/tenant-secret/..." },
        { code: 7000, message: "No route for that URI" },
      ],
    }, { status: 400 })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    const error = await api.listKeys().catch(caught => caught);
    expect(error).toBeInstanceOf(CloudflareObservabilityApiError);
    expect(error.codes).toEqual([7003, 7000]);
    expect(error.message).toBe(
      "Cloudflare Workers Observability API request failed with status 400 (codes: 7003, 7000).",
    );
    expect(String(error)).not.toContain("tenant-secret");
    expect(String(error)).not.toContain("No route for that URI");
  });

  it("keeps an uncoded provider message out of both the caller error and the audit log", async () => {
    // Regression: even an uncoded provider message (or a value echoed past a truncation boundary)
    // must never reach the caller or the audit trail.
    const warnings: unknown[] = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => void warnings.push(...args));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: false,
      errors: [{ message: `${"x".repeat(195)}alice@example.com` }],
    }, { status: 400 })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    const error = await api.listKeys().catch(caught => caught);

    expect(error.codes).toEqual([]);
    expect(error.fromProvider).toBe(true);
    expect(error.message).toBe("Cloudflare Workers Observability API request failed with status 400.");
    expect(error.message).not.toContain("alice");
    // The audit trail also omits provider prose -- not in `error`, and not in `errorStack`.
    expect(warnings.length).toBeGreaterThan(0);
    expect(JSON.stringify(warnings)).not.toContain("alice");
    expect(warnings[0]).toMatchObject({ event: "observability.request.failed", status: 400 });
  });

  it("logs its own message in full when the failure is not the provider's", async () => {
    // The counterpart: withholding is scoped to provider text, so a transport failure -- whose
    // message we author -- must still be logged, or the fix would have blinded the audit trail.
    const warnings: unknown[] = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => void warnings.push(...args));
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network down"); }));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    // A transport failure earns a retry, whose backoff has to be driven under fake timers.
    const pending = api.listKeys().catch(caught => caught);
    await vi.runAllTimersAsync();
    const error = await pending;

    expect(error.fromProvider).toBe(false);
    expect(JSON.stringify(warnings)).toContain("Could not reach the Cloudflare Workers Observability API.");
  });

  it("bounds the codes it retains", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: false,
      errors: Array.from({ length: 9 }, (_, index) => ({ code: index, message: `m${index}` })),
    }, { status: 400 })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    const error = await api.listKeys().catch(caught => caught);
    expect(error.codes).toEqual([0, 1, 2]);
  });

  it("retries one transient read then returns the result", async () => {
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(Response.json({ success: false }, {
        status: 503, headers: { "retry-after": "0" },
      }))
      .mockResolvedValueOnce(Response.json({ success: true, result: [] }));
    vi.stubGlobal("fetch", fetchSpy);
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.listKeys()).resolves.toEqual([]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("does not retry when the provider asks for longer than the budget allows", async () => {
    // A 429 with a long `Retry-After` cannot be satisfied inside a request: retrying sooner only earns
    // a second 429, and honouring it would hold an agent past any useful deadline. Fail fast instead.
    const fetchSpy = vi.fn(async () => Response.json({ success: false }, {
      status: 429, headers: { "retry-after": "30" },
    }));
    vi.stubGlobal("fetch", fetchSpy);
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.listKeys()).rejects.toMatchObject({ status: 429 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("does not retry a status that is not retryable", async () => {
    const fetchSpy = vi.fn(async () => Response.json({ success: false }, { status: 403 }));
    vi.stubGlobal("fetch", fetchSpy);
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.listKeys()).rejects.toMatchObject({ status: 403 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("sends the access token as a bearer credential and nothing else", async () => {
    let headers: Headers | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      headers = new Headers(init?.headers);
      return Response.json({ success: true, result: [] });
    }));
    const api = new CloudflareObservabilityApi(async () => "the-token", ACCOUNT_ID);

    await api.listKeys();

    expect(headers!.get("authorization")).toBe("Bearer the-token");
    // A cookie or an `X-Auth-Key`/`X-Auth-Email` pair would be ambient account-wide authority rather
    // than the scoped OAuth grant this binding is limited to.
    expect(headers!.get("cookie")).toBeNull();
    expect(headers!.get("x-auth-key")).toBeNull();
    expect(headers!.get("x-auth-email")).toBeNull();
  });

  it("reads the token per request, so a refresh takes effect without a new binding", async () => {
    const tokens = ["first", "second"];
    const seen: (string | null)[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ success: true, result: [] });
    }));
    const api = new CloudflareObservabilityApi(async () => tokens.shift() ?? null, ACCOUNT_ID);

    await api.listKeys();
    await api.listKeys();

    expect(seen).toEqual(["Bearer first", "Bearer second"]);
  });

  it("uses the real discovery endpoints for an unfiltered account-wide read", async () => {
    // The inverse of the derived-discovery case: with nothing to constrain, the provider's own `keys`
    // and `values` endpoints are both correct and far cheaper than sampling events.
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      urls.push(String(input));
      return Response.json({ success: true, result: [] });
    }));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await api.listKeys();
    await api.listValues("$metadata.service", "string");

    expect(urls).toEqual([
      expect.stringContaining("/telemetry/keys"),
      expect.stringContaining("/telemetry/values"),
    ]);
  });

  it("derives discovery for an account binding as soon as the caller supplies a filter", async () => {
    // `keys`/`values` ignore the `filters` array, so answering a filtered discovery call from them
    // would silently widen it back to the whole account and mislead the agent about its own data.
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      urls.push(String(input));
      return Response.json({
        success: true,
        result: {
          statistics: { elapsed: 0.01, rows_read: 0, bytes_read: 0 },
          events: { count: 0, events: [] },
        },
      });
    }));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);
    const filter: ObservabilityFilter = {
      kind: "filter", key: "$metadata.level", operation: "eq", type: "string", value: "error",
    };

    await api.listKeys({ filter });

    expect(urls).toEqual([expect.stringContaining("/telemetry/query")]);
  });

  it("rejects invalid result limits before fetching", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.listEvents({ limit: 0 })).rejects.toThrow("limit");
    await expect(api.listEvents({ limit: 1001 })).rejects.toThrow("limit");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("requests calculation series only when explicitly requested or given granularity", async () => {
    const bodies: Array<{ chart?: boolean; ignoreSeries?: boolean; granularity?: number }> = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as typeof bodies[number]);
      return Response.json({
        success: true,
        result: {
          statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 10, abr_level: 2 },
          calculations: [{
            calculation: "count", aggregates: [{ value: 10, count: 5, interval: 2, sampleInterval: 4 }], series: [],
          }],
        },
      });
    }));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    const aggregateOnly = await api.calculate({ calculations: [{ operator: "count" }] });
    await api.calculate({ calculations: [{ operator: "count" }], includeSeries: true });
    await api.calculate({ calculations: [{ operator: "count" }], granularity: 20 });

    expect(bodies[0]).toMatchObject({ chart: false, ignoreSeries: true });
    expect(bodies[1]).toMatchObject({ chart: true, ignoreSeries: false });
    expect(bodies[2]).toMatchObject({ chart: true, ignoreSeries: false, granularity: 20 });
    expect(aggregateOnly.statistics.abrLevel).toBe(2);
    expect(aggregateOnly.calculations[0].aggregates[0]).toMatchObject({ interval: 2, sampleInterval: 4 });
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

  it("keeps the Worker condition when a calculation groups by service", async () => {
    // A caller that groups by `$metadata.service` must not thereby widen the query: the injected
    // condition still has to be present, so the only group that can come back is this Worker's.
    let requestBody: { parameters: { filters: unknown[]; groupBys?: unknown } } | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      requestBody = JSON.parse(String(init?.body));
      return Response.json({
        success: true,
        result: {
          statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 10 },
          calculations: [{
            calculation: "count",
            aggregates: [{
              value: 10, count: 5, interval: 2, sampleInterval: 4,
              groups: [{ key: "$metadata.service", value: "api-worker" }],
            }],
            series: [],
          }],
        },
      });
    }));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    await api.calculate({
      calculations: [{ operator: "count" }],
      groupBys: [{ value: "$metadata.service", type: "string" }],
    });

    expect(requestBody?.parameters.filters).toEqual([
      expect.objectContaining({ key: "$metadata.service", operation: "eq", value: "api-worker" }),
    ]);
    // The group-by really was sent, so the filter above is what keeps the result to one service
    // rather than the group-by having been quietly dropped.
    expect(requestBody?.parameters.groupBys)
      .toEqual([{ value: "$metadata.service", type: "string" }]);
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
  it("rejects a calculation response missing the arrays its type guarantees", async () => {
    // `aggregates` and `series` are non-optional, so passing this through would hand the agent an
    // object whose type promises arrays that are absent -- a raw TypeError inside gadget code where a
    // typed 502 belongs. This exact payload used to be accepted.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 1 },
        calculations: [{ calculation: "count" }],
      },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.calculate({ calculations: [{ operator: "count" }] }))
      .rejects.toMatchObject({ status: 502 });
  });

  it("rejects non-numeric aggregate leaves", async () => {
    // The agent formats and reasons over these as numbers.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 1 },
        calculations: [{
          calculation: "count",
          aggregates: [{ value: "12", count: 1, interval: 1, sampleInterval: 1 }],
          series: [],
        }],
      },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.calculate({ calculations: [{ operator: "count" }] }))
      .rejects.toMatchObject({ status: 502 });
  });

  it("rejects a malformed series bucket", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 1 },
        calculations: [{
          calculation: "count",
          aggregates: [],
          series: [{ time: "2026-08-17T00:00:00Z", data: [{ value: 1 }] }],
        }],
      },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    await expect(api.calculate({ calculations: [{ operator: "count" }] }))
      .rejects.toMatchObject({ status: 502 });
  });

  it("keeps validated group identity on aggregates", async () => {
    // `groups` is how a caller tells which slice an aggregate belongs to, so it is narrowed rather
    // than passed through -- and it has to survive that narrowing intact.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 1 },
        calculations: [{
          calculation: "count",
          alias: "hits",
          aggregates: [{
            value: 3, count: 3, interval: 1, sampleInterval: 1,
            groups: [{ key: "$metadata.service", value: "api-worker" }],
          }],
          series: [{
            time: "2026-08-17T00:00:00Z",
            data: [{ value: 1, count: 1, interval: 1, sampleInterval: 1 }],
          }],
        }],
      },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    const result = await api.calculate({ calculations: [{ operator: "count" }] });

    expect(result.calculations[0].alias).toBe("hits");
    expect(result.calculations[0].aggregates[0].groups)
      .toEqual([{ key: "$metadata.service", value: "api-worker" }]);
    expect(result.calculations[0].series[0].data[0].value).toBe(1);
  });

  it("drops unknown properties from a calculation response", async () => {
    // Same reason the request side rebuilds field-by-field: extra properties survive RPC validation,
    // and this is a trust boundary.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 1 },
        calculations: [{
          calculation: "count", aggregates: [], series: [], internalCursor: "secret",
        }],
      },
    })));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);

    const result = await api.calculate({ calculations: [{ operator: "count" }] });

    expect(JSON.stringify(result)).not.toContain("secret");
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

  it("continues trace pagination when response filtering shortens a full provider page", async () => {
    let page = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      page++;
      const events = page === 1
        ? Array.from({ length: 100 }, (_, index) => ({
            dataset: "cloudflare-workers", timestamp: index, source: {},
            $metadata: {
              id: `event-1-${index}`,
              service: index === 99 ? "other-worker" : "api-worker",
            },
          }))
        : [{
            dataset: "cloudflare-workers", timestamp: 101, source: {},
            $metadata: { id: "event-2-0", service: "api-worker" },
          }];
      return Response.json({
        success: true,
        result: {
          statistics: { elapsed: 0.01, rows_read: events.length, bytes_read: 10 },
          events: { count: 101, events },
        },
      });
    }));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    const trace = await api.getTrace("trace-id");

    expect(trace.events).toHaveLength(100);
    expect(trace.events.at(-1)?.$metadata.id).toBe("event-2-0");
    expect(trace.truncated).toBe(false);
    expect(page).toBe(2);
  });

  it("does not mark an exact full trace page as truncated when the total is known", async () => {
    const fetchSpy = vi.fn(async () => Response.json({
      success: true,
      result: {
        statistics: { elapsed: 0.01, rows_read: 100, bytes_read: 1000 },
        events: {
          count: 100,
          events: Array.from({ length: 100 }, (_, index) => ({
            dataset: "cloudflare-workers", timestamp: index, source: {},
            $metadata: { id: `event-${index}`, service: "api-worker" },
          })),
        },
      },
    }));
    vi.stubGlobal("fetch", fetchSpy);
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    const trace = await api.getTrace("trace-id");

    expect(trace.events).toHaveLength(100);
    expect(trace.truncated).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("forces a single token refresh and retries on HTTP 401", async () => {
    const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
    const seenAuth: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuth.push(headers.Authorization ?? "");
      if (headers.Authorization === "Bearer stale-token") {
        return Response.json({ success: false, errors: [{ code: 10000, message: "Unauthorized" }] }, { status: 401 });
      }
      return Response.json({
        success: true,
        result: {
          statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 10 },
          events: {
            count: 1,
            events: [{
              dataset: "cloudflare-workers",
              timestamp: 1,
              source: { route: "/health" },
              $metadata: { id: "e1", service: "api-worker", level: "info" },
            }],
          },
        },
      });
    }));

    const api = new CloudflareObservabilityApi(
      async (opts) => {
        tokenCalls.push(opts);
        return opts?.forceRefresh ? "fresh-token" : "stale-token";
      },
      ACCOUNT_ID,
      "api-worker",
    );

    const keys = await api.listKeys();
    expect(keys.map(k => k.key)).toContain("route");
    expect(seenAuth).toEqual(["Bearer stale-token", "Bearer fresh-token"]);
    expect(tokenCalls).toEqual([
      { forceRefresh: false },
      { forceRefresh: true, staleToken: "stale-token" },
    ]);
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

  it("maps a returned envelope path to the name the field is indexed under", () => {
    expect(observabilityFieldKey("source.event")).toBe("event");
    expect(observabilityFieldKey("source.exception.name")).toBe("exception.name");
    // Namespaces that really are addressed by their dotted path are left alone.
    expect(observabilityFieldKey("$metadata.service")).toBe("$metadata.service");
    expect(observabilityFieldKey("$workers.cpuTimeMs")).toBe("$workers.cpuTimeMs");
    expect(observabilityFieldKey("event")).toBe("event");
    // Only the leading segment is a prefix; an inner `source.` is part of the field name.
    expect(observabilityFieldKey("outer.source.event")).toBe("outer.source.event");
  });

  it("derives discoverable keys under their indexed names", async () => {
    stubEvents();
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    const keys = (await api.listKeys()).map(entry => entry.key);

    expect(keys).toEqual(expect.arrayContaining([
      "event", "component", "level", "exception.name", "$metadata.service",
    ]));
    expect(keys.filter(key => key.startsWith("source."))).toEqual([]);
  });

  it("finds values for a field discovered under its indexed name", async () => {
    stubEvents();
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    // The exact round trip that failed: discover `event`, then ask for its values.
    const values = await api.listValues("event", "string");

    expect(values).toEqual([expect.objectContaining({
      key: "event", value: "user_do.reset.surfaced",
    })]);
  });

  it("accepts the envelope path as an alias when reading values", async () => {
    stubEvents();
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    // An agent that copied the path out of a `listEvents` result gets the same answer, reported
    // under the indexed name so the two spellings cannot diverge in later calls.
    const values = await api.listValues("source.event", "string");

    expect(values).toEqual([expect.objectContaining({
      key: "event", value: "user_do.reset.surfaced",
    })]);
  });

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

  it("rewrites envelope paths in calculations and group-bys", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        success: true,
        result: {
          statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 10 },
          calculations: [],
        },
      });
    }));
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, "api-worker");

    await api.calculate({
      calculations: [{ operator: "uniq", key: "source.event", keyType: "string", alias: "kinds" }],
      groupBys: [{ value: "source.component", type: "string" }],
    });

    expect(bodies[0]).toMatchObject({
      parameters: {
        calculations: [{ operator: "uniq", key: "event", keyType: "string", alias: "kinds" }],
        groupBys: [{ value: "component", type: "string" }],
      },
    });
  });

  it("keeps a scope filter alongside a rewritten caller key", () => {
    const filter: ObservabilityFilter = {
      kind: "filter", key: "source.event", operation: "eq", type: "string", value: "x",
    };

    expect(scopeObservabilityFilters("api-worker", filter)).toEqual([
      { kind: "filter", key: "$metadata.service", operation: "eq", type: "string", value: "api-worker" },
      { kind: "filter", key: "event", operation: "eq", type: "string", value: "x" },
    ]);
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
  it("checks the account-level endpoint before probing live telemetry", async () => {
    const api = new CloudflareObservabilityApi(async () => "observer-token", ACCOUNT_ID);
    const base = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/observability`;
    const fetcher = vi.fn(async (url: string, init: RequestInit) =>
      Response.json({ success: true, result: [] }),
    );
    vi.stubGlobal("fetch", fetcher);

    await api.assertAccountTelemetryAccess();

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0]?.[0]).toBe(`${base}/queries?perPage=5`);
    expect(fetcher.mock.calls[0]?.[1]?.method).toBe("GET");
    expect(fetcher.mock.calls[0]?.[1]?.body).toBeUndefined();
    expect(fetcher.mock.calls[1]?.[0]).toBe(`${base}/telemetry/keys`);
    expect(fetcher.mock.calls[1]?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toMatchObject({ limit: 1 });
  });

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

  describe.each(["queries", "keys"] as const)("failure at %s", (endpoint) => {
    it.each(failures)("throws on $name", async ({ status, respond }) => {
      const api = new CloudflareObservabilityApi(async () => "observer-token", ACCOUNT_ID);
      const base = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/observability`;
      const fetcher = vi.fn(async (url: string) =>
        url.endsWith(endpoint === "queries" ? "/queries?perPage=5" : "/telemetry/keys")
          ? respond()
          : Response.json({ success: true, result: [] }),
      );
      vi.stubGlobal("fetch", fetcher);

      const assertion = expect(api.assertAccountTelemetryAccess()).rejects.toMatchObject({
        status,
      });
      await vi.runAllTimersAsync();
      await assertion;
      if (endpoint === "queries") {
        expect(fetcher.mock.calls.every(([url]) => url === `${base}/queries?perPage=5`)).toBe(true);
      }
    });
  });

  it("treats HTTP 403 with Cloudflare rate-limit code 971 as indeterminate instead of access denial (#1398.2)", () => {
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

  it("does not force-refresh or treat non-JSON/rate-limited HTTP 401 as an access denial", async () => {
    for (const respond of [
      () => new Response("<html>WAF 401</html>", { status: 401 }),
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

  it("strips extra RPC properties from search, filters, getTrace, discovery fallback, and non-calculation queries", async () => {
    const sentBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        sentBodies.push({ url, body: JSON.parse(String(init?.body)) });
        if (url.endsWith("/telemetry/keys")) {
          return Response.json({ success: true, result: [] });
        }
        return Response.json({
          success: true,
          result: {
            statistics: { elapsed: 0.01, rows_read: 1, bytes_read: 10 },
            events: {
              count: 1,
              events: [
                {
                  dataset: "cloudflare-workers",
                  timestamp: 1,
                  source: { user_id: "u1" },
                  $metadata: { id: "e1", service: "api-worker", traceId: "trace-1" },
                },
              ],
            },
          },
        });
      }),
    );

    const api = new CloudflareObservabilityApi(async () => "tok", ACCOUNT_ID, "api-worker");

    await api.listEvents({
      filter: {
        kind: "filter",
        key: "source.user_id",
        operation: "eq",
        type: "string",
        value: "u1",
        filterCombination: "or",
        filters: [],
      } as never,
      search: { value: "needle", isRegex: false, matchCase: true, injected: "bad" } as never,
      calculations: [{ operator: "count" }],
      groupBys: [{ value: "$metadata.service", type: "string" }],
      orderBy: { value: "$metadata.service", order: "asc" },
      granularity: 60,
      includeSeries: true,
    } as never);

    const eventsReq = sentBodies.at(-1)!.body as {
      granularity?: unknown;
      chart?: unknown;
      parameters: Record<string, unknown>;
    };
    expect(eventsReq.granularity).toBeUndefined();
    expect(eventsReq.chart).toBeUndefined();
    expect(eventsReq.parameters.calculations).toBeUndefined();
    expect(eventsReq.parameters.groupBys).toBeUndefined();
    expect(eventsReq.parameters.orderBy).toBeUndefined();
    expect(eventsReq.parameters.needle).toEqual({
      value: "needle",
      isRegex: false,
      matchCase: true,
    });
    expect(eventsReq.parameters.filters).toEqual([
      { kind: "filter", key: "$metadata.service", operation: "eq", type: "string", value: "api-worker" },
      { kind: "filter", key: "user_id", operation: "eq", type: "string", value: "u1" },
    ]);

    // getTrace must strip extra fields like search, direction, calculations, filter
    await api.getTrace("trace-1", {
      search: { value: "should-not-pass" },
      direction: "prev",
      calculations: [{ operator: "count" }],
      filter: { kind: "filter", key: "x", operation: "eq", type: "string", value: "y" },
    } as never);
    const traceReq = sentBodies.at(-1)!.body as {
      offsetDirection?: unknown;
      parameters: Record<string, unknown>;
    };
    expect(traceReq.offsetDirection).toBeUndefined();
    expect(traceReq.parameters.needle).toBeUndefined();
    expect(traceReq.parameters.calculations).toBeUndefined();
    expect(traceReq.parameters.filters).toEqual([
      { kind: "filter", key: "$metadata.service", operation: "eq", type: "string", value: "api-worker" },
      { kind: "filter", key: "$metadata.traceId", operation: "eq", type: "string", value: "trace-1" },
    ]);

    // listKeys fallback via #discoverySample must strip extra cursor/direction/calculations
    await api.listKeys({
      search: { value: "needle", extra: 123 } as never,
      cursor: "evil-cursor",
      direction: "prev",
      calculations: [{ operator: "count" }],
    } as never);
    const sampleReq = sentBodies.at(-1)!.body as {
      offset?: unknown;
      offsetDirection?: unknown;
      parameters: Record<string, unknown>;
    };
    expect(sampleReq.offset).toBeUndefined();
    expect(sampleReq.offsetDirection).toBeUndefined();
    expect(sampleReq.parameters.calculations).toBeUndefined();
    expect(sampleReq.parameters.needle).toEqual({ value: "needle" });
  });

  it("sends required type in /telemetry/values requests (#1398.1)", async () => {
    let sentBody: Record<string, unknown> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        sentBody = JSON.parse(String(init?.body));
        return Response.json({
          success: true,
          result: [{ key: "$metadata.statusCode", value: 200, type: "number" }],
        });
      }),
    );
    const api = new CloudflareObservabilityApi(async () => "tok", ACCOUNT_ID);
    const values = await api.listValues("$metadata.statusCode", "number", { limit: 10 });
    expect(values).toEqual([{ key: "$metadata.statusCode", value: 200, type: "number", dataset: undefined }]);
    expect(sentBody).toMatchObject({
      datasets: ["cloudflare-workers"],
      key: "$metadata.statusCode",
      type: "number",
      limit: 10,
    });
  });

  it("does not force-refresh on HTTP 401 confirmed permission refusal (9109 / 10023) (#1398.2)", async () => {
    for (const code of [9109, 10023]) {
      const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json(
            { success: false, errors: [{ code, message: "Unauthorized to access requested resource" }] },
            { status: 401 },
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
  });

  it("classifies full error envelope (including error_chain and >3 errors) before trimming diagnostic codes (#1398.4)", async () => {
    const envelopes = [
      {
        status: 403,
        body: {
          success: false,
          errors: [
            {
              code: 10000,
              message: "Authentication error",
              error_chain: [{ code: 971, message: "Too many requests" }],
            },
          ],
        },
        expectedCodes: [10000],
      },
      {
        status: 403,
        body: {
          success: false,
          errors: [
            { code: 1001, message: "m1" },
            { code: 1002, message: "m2" },
            { code: 1003, message: "m3" },
            { code: 971, message: "Too many requests" },
          ],
        },
        expectedCodes: [1001, 1002, 1003],
      },
      {
        status: 401,
        body: {
          success: false,
          errors: [
            {
              code: 10000,
              message: "Authentication error",
              error_chain: [{ code: 971, message: "Too many requests" }],
            },
          ],
        },
        expectedCodes: [10000],
      },
    ];
    for (const testCase of envelopes) {
      const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json(testCase.body, { status: testCase.status })),
      );
      const api = new CloudflareObservabilityApi(async (opts) => {
        tokenCalls.push(opts);
        return "tok-1";
      }, ACCOUNT_ID);
      const err = await api.listKeys().catch((e) => e);
      expect(err).toBeInstanceOf(CloudflareObservabilityApiError);
      expect((err as CloudflareObservabilityApiError).codes).toEqual(testCase.expectedCodes);
      expect(deniesAccess(err)).toBe(false);
      expect(tokenCalls).toEqual([{ forceRefresh: false }]);
    }
  });
});
