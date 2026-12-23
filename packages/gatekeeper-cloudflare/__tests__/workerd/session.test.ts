// Covers the guarantee the README makes and nothing previously tested: every read a session returns
// is recorded on the approval queue. Deleting the `authorizeObservation` await in
// `observability-session.ts` must fail this file.

import { RpcStub, RpcTarget } from "cloudflare:workers";
import type { ApprovalQueue } from "@gadgets/workshop-shared/gatekeeper";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudflareWorkerConfiguratorUI } from "../../src/cloudflare-configurators";
import { CloudflareObservabilityApi } from "../../src/observability-api";
import { CloudflareObservabilitySessionImpl } from "../../src/observability-session";
const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const TEST_NOW = new Date("2026-08-14T12:00:00Z");

type Observation = { title: string; description: string; subresources?: string[] };

const ACCOUNT_SUBRESOURCE = `account/${ACCOUNT_ID}`;

class TestApprovalQueue extends RpcTarget {
  readonly observations: Observation[] = [];
  disposed = 0;

  async authorizeObservation(entry: Observation): Promise<void> {
    this.observations.push(entry);
  }

  [Symbol.dispose](): void {
    this.disposed++;
  }
}

const STATISTICS = { elapsed: 1, rows_read: 10, bytes_read: 100 };

function event(id: string, service = "api-worker") {
  return {
    dataset: "cloudflare-workers",
    timestamp: TEST_NOW.valueOf(),
    source: { message: "hello" },
    $metadata: { id, service, level: "info", traceId: "trace-1" },
  };
}

/** One provider response for every view the session can request. */
function stubProvider() {
  const fetchSpy = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const result: Record<string, unknown> = { statistics: STATISTICS };
    if (body.view === "events") result.events = { count: 1, events: [event("e1")] };
    if (body.view === "invocations") result.invocations = { "req-1": [event("e1")] };
    if (body.view === "traces") {
      result.traces = [
        {
          traceId: "trace-1",
          traceStartMs: 1,
          traceEndMs: 2,
          traceDurationMs: 1,
          rootSpanName: "fetch",
          rootTransactionName: "GET /",
          service: ["api-worker"],
          spans: 1,
        },
      ];
    }
    if (body.view === "calculations") {
      result.calculations = [
        {
          calculation: "count",
          aggregates: [{ value: 1, count: 1, interval: 1, sampleInterval: 1 }],
          series: [],
        },
      ];
    }
    if (body.key !== undefined) {
      return Response.json({
        success: true,
        result: [{ key: body.key, type: "string", value: "x", dataset: "cloudflare-workers" }],
      });
    }
    if (body.view === undefined) {
      return Response.json({
        success: true,
        result: [{ key: "$metadata.level", type: "string", lastSeenAt: 1 }],
      });
    }
    return Response.json({ success: true, result });
  });
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

function newSession(opts?: { workerName?: string }) {
  const queue = new TestApprovalQueue();
  const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID, opts?.workerName);
  const session = new CloudflareObservabilitySessionImpl(
    api,
    new RpcStub(queue) as unknown as RpcStub<ApprovalQueue>,
    opts?.workerName
      ? `Worker ${opts.workerName} in Cloudflare account ${ACCOUNT_ID}`
      : `Cloudflare account ${ACCOUNT_ID}`,
    ACCOUNT_SUBRESOURCE,
  );
  return { queue, session };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(TEST_NOW);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("observation authorization", () => {
  // Parameterized so a method added later without an `#observe` wrapper is a visible omission here
  // rather than a silent gap.
  const reads: Array<[string, (session: CloudflareObservabilitySessionImpl) => Promise<unknown>]> =
    [
      ["listKeys", (session) => session.listKeys()],
      ["listValues", (session) => session.listValues("$metadata.level", "string")],
      ["listEvents", (session) => session.listEvents()],
      ["listInvocations", (session) => session.listInvocations()],
      ["listTraces", (session) => session.listTraces()],
      ["getTrace", (session) => session.getTrace("trace-1")],
      ["calculate", (session) => session.calculate({ calculations: [{ operator: "count" }] })],
    ];

  it.each(reads)(
    "%s records exactly one observation, reporting the binding",
    async (_name, read) => {
      stubProvider();
      const { queue, session } = newSession();

      await read(session);

      expect(queue.observations).toHaveLength(1);
      expect(queue.observations[0]!.title).toBeTruthy();
      expect(queue.observations[0]!.description).toContain(ACCOUNT_ID);
      expect(queue.observations[0]!.subresources).toEqual([ACCOUNT_SUBRESOURCE]);
    },
  );

  it("records the observation even when the read returned nothing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          success: true,
          result: { statistics: STATISTICS, events: { count: 0, events: [] } },
        }),
      ),
    );
    const { queue, session } = newSession();

    await session.listEvents();

    expect(queue.observations).toHaveLength(1);
    expect(queue.observations[0]!.description).toContain("returned 0 events");
    // An empty answer still says something about the account, so it is checked like any other.
    expect(queue.observations[0]!.subresources).toEqual([ACCOUNT_SUBRESOURCE]);
  });


  it("does not record an observation when the read failed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ success: false, errors: [{ message: "nope" }] }, { status: 403 }),
      ),
    );
    const { queue, session } = newSession();

    await expect(session.listEvents()).rejects.toThrow(/403|nope/);
    expect(queue.observations).toEqual([]);
  });


});

describe("session lifetime", () => {

  it("authorizes reads right up until it is disposed", async () => {
    stubProvider();
    const { queue, session } = newSession();

    await session.listEvents();
    session[Symbol.dispose]();

    expect(queue.observations).toHaveLength(1);
  });
});

async function runWithTimers<T>(promise: Promise<T>): Promise<T> {
  const settled = promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await vi.runAllTimersAsync();
  const outcome = await settled;
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

describe("timeframe coercion and Worker configurator discovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(TEST_NOW);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("accepts ISO-8601 string and epoch millisecond timeframes in session reads and formats ISO range observations", async () => {
    stubProvider();
    const queue = new TestApprovalQueue();
    const api = new CloudflareObservabilityApi(async () => "token", ACCOUNT_ID);
    const session = new CloudflareObservabilitySessionImpl(
      api,
      new RpcStub(queue) as unknown as RpcStub<ApprovalQueue>,
      `Cloudflare account ${ACCOUNT_ID}`,
      ACCOUNT_SUBRESOURCE,
    );

    await session.listEvents({
      timeframe: {
        from: "2026-08-14T11:00:00Z",
        to: "2026-08-14T12:00:00Z",
      },
    });
    await session.listKeys({
      timeframe: {
        from: Date.parse("2026-08-14T10:30:00Z"),
        to: Date.parse("2026-08-14T12:00:00Z"),
      },
    });

    expect(queue.observations).toHaveLength(2);
    expect(queue.observations[0]!.description).toContain(
      "2026-08-14T11:00:00.000Z to 2026-08-14T12:00:00.000Z",
    );
    expect(queue.observations[1]!.description).toContain(
      "2026-08-14T10:30:00.000Z to 2026-08-14T12:00:00.000Z",
    );
  });


  it("merges deployed Workers scripts with observability services in listWorkers and degrades cleanly when one source fails", async () => {
    let scriptsStatus = 200;
    let telemetryStatus = 200;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        if (url.pathname.endsWith(`/accounts/${ACCOUNT_ID}/workers/scripts`)) {
          if (scriptsStatus !== 200) {
            return Response.json(
              { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
              { status: scriptsStatus },
            );
          }
          return Response.json({
            success: true,
            errors: [],
            messages: [],
            result: [
              { id: "quiet-deployed-worker", modified_on: "2026-08-14T08:00:00Z" },
              { id: "shared-worker", modified_on: "2026-08-14T09:00:00Z" },
            ],
          });
        }
        if (
          url.pathname.endsWith(`/accounts/${ACCOUNT_ID}/workers/observability/telemetry/values`)
        ) {
          if (telemetryStatus !== 200) {
            return Response.json(
              { success: false, errors: [{ code: 10000, message: "Observability forbidden" }] },
              { status: telemetryStatus },
            );
          }
          return Response.json({
            success: true,
            result: [
              {
                key: "$metadata.service",
                type: "string",
                value: "shared-worker",
                dataset: "cloudflare-workers",
              },
              {
                key: "$metadata.service",
                type: "string",
                value: "telemetry-only-worker",
                dataset: "cloudflare-workers",
              },
            ],
          });
        }
        throw new Error(`Unexpected URL ${url.pathname}`);
      }),
    );

    const ui = new CloudflareWorkerConfiguratorUI(async () => "token");
    const merged = await ui.listWorkers(ACCOUNT_ID, "");
    expect(merged).toEqual([
      {
        value: "quiet-deployed-worker",
        title: "quiet-deployed-worker",
        subtitle: "2026-08-14T08:00:00Z",
      },
      { value: "shared-worker", title: "shared-worker", subtitle: "2026-08-14T09:00:00Z" },
      { value: "telemetry-only-worker", title: "telemetry-only-worker" },
    ]);

    const filtered = await ui.listWorkers(ACCOUNT_ID, "QUIET");
    expect(filtered.map((item) => item.value)).toEqual(["quiet-deployed-worker"]);

    telemetryStatus = 403;
    const scriptsOnly = await ui.listWorkers(ACCOUNT_ID, "");
    expect(scriptsOnly.map((item) => item.value)).toEqual([
      "quiet-deployed-worker",
      "shared-worker",
    ]);

    telemetryStatus = 200;
    scriptsStatus = 403;
    const telemetryOnly = await ui.listWorkers(ACCOUNT_ID, "");
    expect(telemetryOnly.map((item) => item.value)).toEqual([
      "shared-worker",
      "telemetry-only-worker",
    ]);

    telemetryStatus = 403;
    scriptsStatus = 403;
    await expect(ui.listWorkers(ACCOUNT_ID, "")).rejects.toThrow();

    // Exact match is promoted ahead of the 100-item cap while keeping relative order of others.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        return url.pathname.endsWith(`/client/v4/accounts/${ACCOUNT_ID}/workers/scripts`)
          ? Response.json({
              success: true,
              errors: [],
              messages: [],
              result: Array.from({ length: 100 }, (_, i) => ({ id: `checkout-preview-${i}` })),
            })
          : Response.json({
              success: true,
              result: [{ key: "$metadata.service", type: "string", value: "checkout", dataset: "cloudflare-workers" }],
            });
      }),
    );
    const exactPromoted = await ui.listWorkers(ACCOUNT_ID, "checkout");
    expect(exactPromoted).toHaveLength(100);
    expect(exactPromoted.slice(0, 3).map((item) => item.value)).toEqual([
      "checkout",
      "checkout-preview-0",
      "checkout-preview-1",
    ]);
  });

  it("propagates lookup failure when one source fails and the surviving source has no matches (#1398.3)", async () => {
    let scripts: Array<{ id: string; modified_on?: string }> = [];
    let telemetryStatus = 503;
    let scriptsStatus = 200;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname === `/client/v4/accounts/${ACCOUNT_ID}/workers/scripts`) {
          if (scriptsStatus !== 200) {
            return Response.json(
              { success: false, errors: [{ code: 10000, message: "scripts unavailable" }] },
              { status: scriptsStatus },
            );
          }
          return Response.json({ success: true, errors: [], messages: [], result: scripts });
        }
        if (url.pathname.endsWith(`/accounts/${ACCOUNT_ID}/workers/observability/telemetry/values`)) {
          if (telemetryStatus !== 200) {
            return Response.json(
              { success: false, errors: [{ code: 10000, message: "telemetry unavailable" }] },
              { status: telemetryStatus },
            );
          }
          return Response.json({
            success: true,
            result: [{ key: "$metadata.service", type: "string", value: "telemetry-only-worker", dataset: "cloudflare-workers" }],
          });
        }
        throw new Error(`Unexpected URL ${url.pathname}`);
      }),
    );

    const ui = new CloudflareWorkerConfiguratorUI(async () => "token");

    // /workers/scripts succeeded with an empty list while telemetry returned 503 -> propagate error
    await expect(runWithTimers(ui.listWorkers(ACCOUNT_ID, ""))).rejects.toThrow(/503/);

    // /workers/scripts returns one worker, telemetry fails: matching query returns partial match,
    // non-matching query propagates the telemetry failure instead of silently returning [].
    scripts = [{ id: "deployed-worker" }];
    expect(
      (await runWithTimers(ui.listWorkers(ACCOUNT_ID, "deployed"))).map((item) => item.value),
    ).toEqual(["deployed-worker"]);
    await expect(runWithTimers(ui.listWorkers(ACCOUNT_ID, "telemetry-only"))).rejects.toThrow(/503/);

    // Mirror case: telemetry succeeds with telemetry-only-worker while /workers/scripts fails.
    telemetryStatus = 200;
    scriptsStatus = 503;
    expect(
      (await runWithTimers(ui.listWorkers(ACCOUNT_ID, "telemetry"))).map((item) => item.value),
    ).toEqual(["telemetry-only-worker"]);
    await expect(runWithTimers(ui.listWorkers(ACCOUNT_ID, "deployed"))).rejects.toThrow(/503/);

    // Confirmed script-list permission denial (structured 403) preserves empty telemetry search results (1398-B3).
    telemetryStatus = 200;
    scriptsStatus = 403;
    expect(await runWithTimers(ui.listWorkers(ACCOUNT_ID, "nonmatching-query"))).toEqual([]);

    // Confirmed telemetry permission denial (structured 403) preserves empty scripts search results.
    telemetryStatus = 403;
    scriptsStatus = 200;
    expect(await runWithTimers(ui.listWorkers(ACCOUNT_ID, "nonmatching-query"))).toEqual([]);

    // Unstructured proxy/WAF 403 on script-list must still propagate when telemetry finds no matches.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        if (url.pathname.endsWith(`/client/v4/accounts/${ACCOUNT_ID}/workers/scripts`)) {
          return new Response("Proxy 403", { status: 403 });
        }
        return Response.json({ success: true, errors: [], messages: [], result: [] });
      }),
    );
    await expect(
      runWithTimers(ui.listWorkers(ACCOUNT_ID, "nonmatching-query")),
    ).rejects.toThrow(/403/);

    // Code-less telemetry 403 without the documented `Forbidden` + `messages` envelope must
    // propagate when /workers/scripts finds no matches instead of collapsing to [].
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        if (url.pathname.endsWith(`/accounts/${ACCOUNT_ID}/workers/observability/telemetry/values`)) {
          return Response.json(
            { success: false, errors: [{ message: "gateway forbidden without messages" }] },
            { status: 403 },
          );
        }
        return Response.json({ success: true, errors: [], messages: [], result: [] });
      }),
    );
    await expect(
      runWithTimers(ui.listWorkers(ACCOUNT_ID, "nonmatching-query")),
    ).rejects.toThrow(/403/);

    // Documented code-less Workers Observability 403 (`Forbidden` + `messages`) is a confirmed
    // telemetry denial and preserves empty /workers/scripts search results.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        if (url.pathname.endsWith(`/accounts/${ACCOUNT_ID}/workers/observability/telemetry/values`)) {
          return Response.json(
            {
              success: false,
              errors: [{ message: "Forbidden", detail: "Missing telemetry permission" }],
              messages: [{ message: "Forbidden" }],
            },
            { status: 403 },
          );
        }
        return Response.json({ success: true, errors: [], messages: [], result: [] });
      }),
    );
    expect(await runWithTimers(ui.listWorkers(ACCOUNT_ID, "nonmatching-query"))).toEqual([]);

    // Cloudflare gateway routing failures (7003 / 7000) on /workers/scripts must propagate
    // when telemetry finds no matches rather than looking like an empty search (1398-P8-2).
    for (const routingCode of [7003, 7000]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          const url = new URL(
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          );
          if (url.pathname.endsWith(`/client/v4/accounts/${ACCOUNT_ID}/workers/scripts`)) {
            return Response.json(
              {
                success: false,
                errors: [{ code: routingCode, message: "Could not route to workers/scripts" }],
              },
              { status: 403 },
            );
          }
          return Response.json({ success: true, errors: [], messages: [], result: [] });
        }),
      );
      await expect(
        runWithTimers(ui.listWorkers(ACCOUNT_ID, "nonmatching-query")),
      ).rejects.toThrow(/403/);
    }

    // HTTP 403 on /workers/scripts carrying numeric error codes without `success: false` must NOT
    // be suppressed as a confirmed permission denial.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        if (url.pathname.endsWith(`/client/v4/accounts/${ACCOUNT_ID}/workers/scripts`)) {
          return Response.json(
            { errors: [{ code: 10000, message: "proxy error without success:false" }] },
            { status: 403 },
          );
        }
        return Response.json({ success: true, errors: [], messages: [], result: [] });
      }),
    );
    await expect(
      runWithTimers(ui.listWorkers(ACCOUNT_ID, "nonmatching-query")),
    ).rejects.toThrow(/403/);

    // Malformed /workers/scripts payloads (non-array result or invalid Worker rows) must throw instead of silently
    // returning [] when telemetry also returns 403 or finds no match, while still allowing usable
    // telemetry matches when available (1398-P5-3).
    for (const [badScriptsResult, expectedErr] of [
      [{ unexpected: "object" }, /Cloudflare API .*workers\/scripts.*failed \(HTTP 200\)/],
      [[null], /unexpected response shape/],
      [[{ id: "" }], /unexpected response shape/],
      [[{ id: "ok", modified_on: 123 }], /unexpected response shape/],
    ] as const) {
      let malformedTelemetryMode: "403" | "empty" | "match" = "403";
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          const url = new URL(
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          );
          if (url.pathname.endsWith(`/client/v4/accounts/${ACCOUNT_ID}/workers/scripts`)) {
            return Response.json({ success: true, errors: [], messages: [], result: badScriptsResult });
          }
          if (malformedTelemetryMode === "403") {
            return Response.json(
              { success: false, errors: [{ code: 10000, message: "telemetry forbidden" }] },
              { status: 403 },
            );
          }
          if (malformedTelemetryMode === "empty") {
            return Response.json({ success: true, errors: [], messages: [], result: [] });
          }
          return Response.json({
            success: true,
            result: [{ key: "$metadata.service", type: "string", value: "telemetry-only-worker", dataset: "cloudflare-workers" }],
          });
        }),
      );
      await expect(runWithTimers(ui.listWorkers(ACCOUNT_ID, ""))).rejects.toThrow(expectedErr);
      malformedTelemetryMode = "empty";
      await expect(runWithTimers(ui.listWorkers(ACCOUNT_ID, ""))).rejects.toThrow(expectedErr);
      malformedTelemetryMode = "match";
      expect(
        (await runWithTimers(ui.listWorkers(ACCOUNT_ID, "telemetry"))).map((item) => item.value),
      ).toEqual(["telemetry-only-worker"]);
    }
  });

  it("caps secondary-source wait on empty queries or exact matches while waiting for slower exact matches on partial hits", async () => {
    const ui = new CloudflareWorkerConfiguratorUI(async () => "token");
    let resolveSlowScripts: ((resp: Response) => void) | undefined;
    let resolveSlowTelemetry: ((resp: Response) => void) | undefined;
    let mode: "slow-scripts-telemetry-match" | "slow-telemetry-scripts-match" | "slow-scripts-telemetry-empty-503" =
      "slow-scripts-telemetry-match";

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        const isScripts = url.pathname.endsWith(`/client/v4/accounts/${ACCOUNT_ID}/workers/scripts`);
        if (mode === "slow-scripts-telemetry-match") {
          if (isScripts) {
            return new Promise<Response>((resolve) => {
              resolveSlowScripts = resolve;
            });
          }
          return Promise.resolve(
            Response.json({
              success: true,
              result: [
                {
                  key: "$metadata.service",
                  type: "string",
                  value: "fast-telemetry-worker",
                  dataset: "cloudflare-workers",
                },
              ],
            }),
          );
        }
        if (mode === "slow-telemetry-scripts-match") {
          if (isScripts) {
            return Promise.resolve(
              Response.json({
                success: true,
                errors: [],
                messages: [],
                result: [{ id: "fast-scripts-worker", modified_on: "2026-08-14T09:00:00Z" }],
              }),
            );
          }
          return new Promise<Response>((resolve) => {
            resolveSlowTelemetry = resolve;
          });
        }
        if (isScripts) {
          return new Promise<Response>((resolve) => {
            setTimeout(() => {
              resolve(
                Response.json(
                  { success: false, errors: [{ code: 10000, message: "scripts unavailable" }] },
                  { status: 503 },
                ),
              );
            }, 5_000);
          });
        }
        return Promise.resolve(Response.json({ success: true, result: [] }));
      }),
    );

    // 1. Telemetry matches immediately with an exact match while /workers/scripts hangs: resolves after the 1.5s grace budget.
    const telemetryFirst = ui.listWorkers(ACCOUNT_ID, "fast-telemetry-worker");
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await telemetryFirst).map((item) => item.value)).toEqual(["fast-telemetry-worker"]);
    // Late settlement of /workers/scripts must not trigger unhandled rejections.
    resolveSlowScripts?.(Response.json({ success: false, errors: [{ code: 10000, message: "late 503" }] }, { status: 503 }));

    // 2. /workers/scripts matches immediately with an exact match while telemetry hangs: resolves after the 1.5s grace budget.
    mode = "slow-telemetry-scripts-match";
    const scriptsFirst = ui.listWorkers(ACCOUNT_ID, "fast-scripts-worker");
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await scriptsFirst).map((item) => item.value)).toEqual(["fast-scripts-worker"]);
    resolveSlowTelemetry?.(Response.json({ success: false, errors: [{ code: 10000, message: "late 400" }] }, { status: 400 }));

    // 2b. Fast substring match ("checkout-preview") must NOT cut off a slower exact match ("checkout").
    let resolveExactTelemetry: ((resp: Response) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname.endsWith(`/client/v4/accounts/${ACCOUNT_ID}/workers/scripts`)) {
          return Promise.resolve(
            Response.json({ success: true, errors: [], messages: [], result: [{ id: "checkout-preview", modified_on: "2026-08-14T09:00:00Z" }] }),
          );
        }
        return new Promise<Response>((resolve) => {
          resolveExactTelemetry = resolve;
        });
      }),
    );
    let substringSettled = false;
    const substringQuery = ui.listWorkers(ACCOUNT_ID, "checkout").then((rows) => {
      substringSettled = true;
      return rows;
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(substringSettled).toBe(false);
    resolveExactTelemetry?.(
      Response.json({
        success: true,
        result: [{ key: "$metadata.service", type: "string", value: "checkout", dataset: "cloudflare-workers" }],
      }),
    );
    expect((await substringQuery).map((item) => item.value)).toEqual(["checkout", "checkout-preview"]);

    // Restore original stub for step 3.
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const isScripts = url.pathname.endsWith(`/client/v4/accounts/${ACCOUNT_ID}/workers/scripts`);
        if (isScripts) {
          return new Promise<Response>((resolve) => {
            setTimeout(() => {
              resolve(Response.json({ success: false, errors: [{ code: 10000, message: "scripts unavailable" }] }, { status: 503 }));
            }, 5_000);
          });
        }
        return Promise.resolve(Response.json({ success: true, result: [] }));
      }),
    );

    // 3. Telemetry returns no match while /workers/scripts fails after 5s: must wait past 1.5s and propagate 503.
    mode = "slow-scripts-telemetry-empty-503";
    let settled = false;
    const noMatchWait = ui.listWorkers(ACCOUNT_ID, "missing").then(
      () => {
        settled = true;
      },
      (err) => {
        settled = true;
        throw err;
      },
    );
    const noMatchExpectation = expect(noMatchWait).rejects.toThrow(/503/);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(3_500);
    await noMatchExpectation;
    expect(settled).toBe(true);
  });
});
