import { describe, expect, it } from "vitest";
import {
  buildSafeDashboardUrl,
  classifyCloudflareUpstreamError,
  parseRateLimitResetSeconds,
  parseRetryAfterSeconds,
  type ClassifiedCloudflareError,
  type ClassifyCloudflareErrorInput,
} from "../src/metadata/remediation.js";
import {
  buildSafeDashboardUrl as buildSafeUpstreamDashboardUrl,
  classifyUpstreamHttpError,
  extractEnvelopeErrorCodes,
  GatekeeperUpstreamError,
} from "../src/metadata/upstream-errors.js";
import { CF_SLICES } from "../src/metadata/routes.js";

type SliceId = keyof typeof CF_SLICES;

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const DASH = `https://dash.cloudflare.com/${ACCOUNT}/workers-and-pages`;
const OBSERVABILITY_DASH = `${DASH}/observability`;
const SERVICE_DASH = `https://dash.cloudflare.com/${ACCOUNT}/workers/services/view/edge-api/production/observability`;
const WORKER_ID = "11111111-2222-3333-4444-555555555555";

/** A Cloudflare v4 error envelope; the messages must never be echoed. */
function errors(...codes: number[]) {
  return { success: false, errors: codes.map((code) => ({ code, message: "SECRET_CANARY" })) };
}

/** `route` is "METHOD path", with the path relative to the account's `/workers/` API. */
function classify(
  status: number,
  route: string,
  body: unknown,
  sliceId?: SliceId,
  extra?: Partial<ClassifyCloudflareErrorInput>,
): ClassifiedCloudflareError {
  const [method, path] = route.split(" ") as [string, string];
  return classifyCloudflareUpstreamError({
    status,
    method,
    path: `/accounts/${ACCOUNT}/workers/${path}`,
    body,
    slice: sliceId ? CF_SLICES[sliceId] : undefined,
    boundValues: { account_id: ACCOUNT, script_name: "edge", worker_name: "edge-api" },
    ...extra,
  });
}

describe("Cloudflare error classification", () => {
  const deployments = "GET scripts/edge/deployments";
  const worker = `GET workers/${WORKER_ID}`;
  const upload = `POST workers/${WORKER_ID}/versions`;
  const script = "worker-script";

  const denied = { kind: "missing_permission", action: "reconnect_token", observerIndeterminate: false } as const;
  const exact = (code: number) => ({ confidence: "exact-code", matchedCode: code }) as const;
  const unverified = { confidence: "status-fallback", observerIndeterminate: true } as const;
  const badToken = { kind: "authentication_failed", action: "reconnect_token", observerIndeterminate: true } as const;
  const rateLimited = { kind: "rate_limited", retryable: true, observerIndeterminate: true } as const;
  const transient = { kind: "upstream_transient", retryable: true, observerIndeterminate: true } as const;
  const quota = { kind: "quota_exceeded", observerIndeterminate: true } as const;
  const routing = { kind: "unknown", observerIndeterminate: true } as const;
  const spoofed = { errors: [{ code: 10023, message: "SECRET_CANARY" }] };

  it.each<[string, number, string, unknown, SliceId | undefined, Partial<ClassifiedCloudflareError>]>([
    ["missing permission", 403, upload, errors(10023), script, { ...denied, ...exact(10023), dashboardUrl: DASH }],
    ["script not found", 404, deployments, errors(10007), script, { kind: "resource_not_found", action: "check_input" }],
    ["ambiguous code 10000 on 403", 403, deployments, errors(10000), script, { kind: "missing_permission" }],
    ["9109 on 403", 403, deployments, errors(9109), script, denied],
    ["10023 on 403", 403, deployments, errors(10023), script, { ...denied, ...exact(10023) }],
    ["10023 on 401, no slice", 401, upload, errors(10023), undefined, { ...denied, ...exact(10023), codes: [10023] }],
    ["9109 on 401", 401, deployments, errors(9109), script, { ...denied, ...exact(9109), codes: [9109] }],
    ["plain-text 403", 403, deployments, undefined, undefined, { ...unverified, kind: "missing_permission" }],
    ["403 without success", 403, deployments, spoofed, undefined, { ...unverified, kind: "missing_permission", codes: [] }],
    ["404 with an unknown code", 404, worker, errors(99999), undefined, { ...unverified, kind: "resource_not_found" }],
    [
      "10007 without a slice",
      404,
      worker,
      errors(10007),
      undefined,
      { ...exact(10007), kind: "resource_not_found", observerIndeterminate: false },
    ],
    ["tag count limit", 403, upload, errors(100103), undefined, { ...quota, ...exact(100103) }],
    ["code 6003 on 403", 403, deployments, errors(6003), script, badToken],
    ["code 10000 on 401", 401, deployments, errors(10000), script, badToken],
    ["401 with no envelope", 401, deployments, {}, script, badToken],
    ["routing 7003 beside not-found", 404, deployments, errors(7003, 10007), script, { ...routing, matchedCode: 7003 }],
    ["routing 7003 beside token code 10000", 401, deployments, errors(10000, 7003), script, { ...routing, matchedCode: 7003 }],
    ["routing 7003 beside token code 6003", 401, deployments, errors(6003, 7003), script, { ...routing, matchedCode: 7003 }],
    ["token code 6003 beside permission", 401, deployments, errors(6003, 10023), script, badToken],
    ["routing 7000 beside permission", 403, deployments, errors(7000, 10023), script, { ...routing, matchedCode: 7000 }],
    ["rate-limit code on 401", 401, deployments, errors(971), script, rateLimited],
    ["429 with a permission code", 429, deployments, errors(9109), script, rateLimited],
    ["503 with an auth code", 503, deployments, errors(6003), script, transient],
    ["500 with a permission code", 500, deployments, errors(10023), script, transient],
  ])("%s", (_name, status, route, body, slice, expected) => {
    const result = classify(status, route, body, slice);
    expect(result).toMatchObject(expected);
    expect(JSON.stringify(result)).not.toContain("CANARY");
  });

  it.each<[number, string, number, ClassifiedCloudflareError["kind"]]>([
    [400, `POST workers/${WORKER_ID}/versions`, 10021, "invalid_request"],
    [404, `GET workers/${WORKER_ID}/versions/v1`, 100146, "resource_not_found"],
    [400, "POST scripts/edge/deployments", 10210, "invalid_request"],
  ])("HTTP %i %s with code %i asks to check the input", (status, route, code, kind) => {
    const result = classify(status, route, errors(code), script);
    expect(result).toMatchObject({ kind, confidence: "exact-code", action: "check_input", dashboardUrl: DASH });
    expect(result.summary).toContain(String(code));
    expect(JSON.stringify(result)).not.toContain("CANARY");
  });

  it("honours Retry-After on a 429", () => {
    const result = classify(429, deployments, errors(9109), script, { retryAfterHeader: "12" });
    expect(result.retryAfterSeconds).toBe(12);
  });

  it.each<[SliceId | undefined, string, string]>([
    ["worker-observability", "query", SERVICE_DASH],
    ["account-observability", "query", OBSERVABILITY_DASH],
    [undefined, "keys", OBSERVABILITY_DASH],
  ])("maps observability code 10104 to a reconnect (slice %s, telemetry/%s)", (slice, endpoint, dashboardUrl) => {
    const result = classify(403, `POST observability/telemetry/${endpoint}`, errors(10104), slice);
    expect(result).toMatchObject({ ...denied, confidence: "exact-code", matchedCode: 10104, dashboardUrl });
    expect(result.summary).toContain("10104");
    expect(result.steps.join(" ")).toContain("Workers Observability Read");
    expect(JSON.stringify(result)).not.toContain("CANARY");
  });

  const query = "POST observability/telemetry/query";
  const keys = "POST observability/telemetry/keys";

  it.each<[number, string, number[], SliceId, boolean | undefined, "retry_later" | "verify_state"]>([
    [408, keys, [], "worker-observability", undefined, "retry_later"],
    // telemetry/query is dynamic: a write unless the caller declares a dry run.
    [408, query, [10000], "worker-observability", undefined, "verify_state"],
    [408, query, [10000], "worker-observability", false, "retry_later"],
    [504, `POST workers/${WORKER_ID}/versions`, [], "worker-script", undefined, "verify_state"],
    [408, "POST scripts/edge/deployments", [], "worker-script", undefined, "verify_state"],
  ])("HTTP %i %s %j (%s, mayHaveMutated %s) -> %s", (status, route, codes, slice, mayHaveMutated, action) => {
    const result = classify(status, route, errors(...codes), slice, { mayHaveMutated });
    expect(result).toMatchObject({ ...transient, action, retryable: action === "retry_later" });
  });

  const forbidden = (extra: object = {}) => ({
    success: false,
    errors: [{ message: "Forbidden", ...extra }],
    messages: [],
  });

  it.each(["query", "keys", "values"])("treats a code-less telemetry/%s 403 envelope as a denial", (endpoint) => {
    const body = forbidden({ detail: "SECRET_CANARY" });
    const result = classify(403, `POST observability/telemetry/${endpoint}`, body, "account-observability");
    expect(result).toMatchObject({
      ...denied,
      confidence: "ambiguous",
      retryable: false,
      codes: [],
      dashboardUrl: OBSERVABILITY_DASH,
    });
    expect(result.requiredPermissions).toContain("Account: Workers Observability: Read");
    expect(JSON.stringify(result)).not.toContain("CANARY");
  });

  const chained = (...chain: number[]) => forbidden({ error_chain: chain.map((code) => ({ code, message: "x" })) });
  const proxy = { success: false, errors: [{ message: "Proxy denied" }], messages: [] };
  const account = "account-observability";

  it.each<[string, string, unknown, SliceId]>([
    ["a proxy's plain-text body", keys, "Forbidden by proxy", account],
    ["another message", keys, proxy, account],
    ["a non-telemetry route", deployments, forbidden(), "worker-script"],
    ["the wrong HTTP method", "GET observability/telemetry/keys", forbidden(), account],
    ["a chained rate limit", query, chained(971), account],
    ["a chained routing failure", query, chained(7003), account],
    ["an empty error_chain", query, chained(), account],
  ])("keeps a telemetry-like 403 indeterminate for %s", (_name, route, body, slice) => {
    expect(classify(403, route, body, slice)).toMatchObject(unverified);
  });
});

describe("error code extraction", () => {
  const nested15 = Array.from({ length: 15 }, (_, index) => ({ code: 20001 + index }));
  const deployments403 = (entries: unknown[]) =>
    classify(403, "GET scripts/edge/deployments", { success: false, errors: entries }, "worker-script");

  it("ignores non-numeric codes", () => {
    expect(extractEnvelopeErrorCodes({ errors: [{ code: 10007 }, { code: "bad" }] }).codes).toEqual([10007]);
  });

  it("extracts breadth first so a top-level routing code survives the 16-code cap", () => {
    const result = deployments403([{ code: 10023, error_chain: nested15 }, { code: 7003 }]);
    expect(result.codes).toHaveLength(16);
    expect(result.codes).toContain(7003);
    expect(result.observerIndeterminate).toBe(true);
  });

  it.each([
    ["a non-object entry", [null]],
    ["an entry without a code", [{ message: "x" }]],
    ["a chain that is not a list", { code: 7003 }],
  ])("stays indeterminate when error_chain holds %s", (_label, error_chain) => {
    expect(deployments403([{ code: 10023, error_chain }]).observerIndeterminate).toBe(true);
    expect(deployments403([{ code: 10023, error_chain: null }]).observerIndeterminate).toBe(false);
  });

  it.each([
    [404, "GET workers/edge", 10007, false],
    [404, "GET workers/edge", 100146, true],
    [404, `GET workers/${WORKER_ID}/versions/v1`, 100146, false],
    [404, "GET scripts/edge/deployments", 10071, true],
    [400, "GET workers/edge", 10007, true],
  ])("HTTP %i on %s with code %i: indeterminate is %s", (status, route, code, expected) => {
    expect(classify(status, route, errors(code), "worker-script")).toMatchObject({
      kind: "resource_not_found",
      observerIndeterminate: expected,
    });
  });

  it("stays indeterminate when the cap truncates an unseen code", () => {
    const result = deployments403([{ code: 10023 }, ...nested15, { code: 7003 }]);
    expect(result.codes).toHaveLength(16);
    expect(result.observerIndeterminate).toBe(true);
  });

  it("stays indeterminate when error_chain exceeds the depth cap", () => {
    let chain: object = { code: 7003 };
    for (const code of [4, 3, 2, 1, 10023]) chain = { code, error_chain: [chain] };
    expect(deployments403([chain]).observerIndeterminate).toBe(true);
  });
});

describe("retry delay headers", () => {
  const nowMs = Date.UTC(2026, 0, 1);
  const epoch = nowMs / 1000;

  it.each<[string | null, string | undefined, number, number | undefined]>([
    ["42", undefined, nowMs, 42],
    ["7200", undefined, nowMs, 7200],
    ["invalid", undefined, nowMs, undefined],
    [new Date(nowMs + 7200_000).toUTCString(), undefined, nowMs, 7200],
    ["12", String(epoch + 99), nowMs, 12],
  ])("Retry-After %s with reset %s", (retryAfter, reset, now, expected) => {
    expect(parseRetryAfterSeconds(retryAfter, reset, now)).toBe(expected);
  });

  it.each<[string, number, number | undefined]>([
    ["1015", 1000_000, 15],
    ["8200", 1000_000, 7200],
    ["999", 1000_000, undefined],
    [String(epoch + 45), nowMs, 45],
    [String(epoch - 5), nowMs, undefined],
    ["not-a-timestamp", nowMs, undefined],
  ])("X-RateLimit-Reset %s", (reset, now, expected) => {
    expect(parseRateLimitResetSeconds(reset, now)).toBe(expected);
  });

  it.each([null, "garbage"])("falls back to X-RateLimit-Reset when Retry-After is %s", (retryAfter) => {
    const reset = String(Math.floor(Date.now() / 1000) + 60);
    const parsed = parseRetryAfterSeconds(retryAfter, reset);
    const classified = classify(429, "GET scripts/edge/deployments", errors(971), "worker-script", {
      retryAfterHeader: retryAfter,
      rateLimitResetHeader: reset,
    });
    expect(classified.kind).toBe("rate_limited");
    for (const seconds of [parsed, classified.retryAfterSeconds]) {
      expect(seconds).toBeGreaterThanOrEqual(58);
      expect(seconds).toBeLessThanOrEqual(61);
    }
  });

  it("preserves a delay longer than an hour verbatim", () => {
    const result = classify(429, "GET scripts/edge/deployments", errors(971), "worker-script", {
      retryAfterHeader: "7200",
    });
    expect(result).toMatchObject({ kind: "rate_limited", retryAfterSeconds: 7200 });
    expect(result.steps.join(" ")).toContain("7200 seconds");
  });
});

describe("safe dashboard URLs", () => {
  it.each([
    ["../evil", "https://dash.cloudflare.com/"],
    [ACCOUNT, DASH],
  ])("Cloudflare URL for account %s", (account, url) => {
    expect(buildSafeDashboardUrl("/{account_id}/workers-and-pages", { account_id: account })).toBe(url);
  });

  it.each([
    ["my-worker", `https://dash.example.com/${ACCOUNT}/workers/my-worker`],
    ["../evil", "https://dash.example.com/"],
  ])("provider URL for script %s", (scriptName, url) => {
    const built = buildSafeUpstreamDashboardUrl({
      dashboardOrigin: "https://dash.example.com",
      dashboardPathTemplate: "/{account_id}/workers/{script_name}",
      boundValues: { account_id: ACCOUNT, script_name: scriptName },
      validateParam: (name, value) =>
        name === "account_id" ? /^[a-f0-9]{32}$/.test(value) : /^[a-z0-9-]+$/.test(value),
    });
    expect(built).toBe(url);
  });
});

describe("provider-neutral classification", () => {
  const route = "/accounts/{account_id}/widgets";
  const remediation = {
    dashboardPath: "/{account_id}/widgets",
    requiredPermissions: ["Widgets: Read"],
    enablementSummary: "Enable widgets.",
    enablementSteps: ["Open Widgets."],
  };
  const rule = <K extends ClassifiedCloudflareError["kind"], A extends ClassifiedCloudflareError["action"]>(
    kind: K,
    action: A,
    summary: string,
  ) => ({ kind, action, summary, steps: ["Fix it."] });
  const provider = {
    providerName: "Example",
    dashboardOrigin: "https://dash.example.com",
    boundValues: { account_id: ACCOUNT },
    validateDashboardParam: (name: string, value: string) => name === "account_id" && /^[a-f0-9]{32}$/.test(value),
    routeTemplate: route,
  };

  it("applies a slice error rule and keeps upstream prose out of the error", () => {
    const classified = classifyUpstreamHttpError({
      ...provider,
      status: 403,
      body: { errors: [{ code: 10023, message: "secret internal detail" }] },
      remediation: {
        ...remediation,
        errorCodes: { "10023": rule("missing_permission", "reconnect_token", "Not authorized for widgets.") },
      },
      authFailureCodes: new Set([6003]),
      rateLimitCodes: new Set([971]),
    });
    expect(classified).toMatchObject({
      kind: "missing_permission",
      action: "reconnect_token",
      confidence: "exact-code",
      dashboardUrl: `https://dash.example.com/${ACCOUNT}/widgets`,
    });

    const error = new GatekeeperUpstreamError("Example", "GET", `/accounts/${ACCOUNT}/widgets`, classified);
    expect(error.name).toBe("GatekeeperUpstreamError");
    expect(error.message).toContain("Not authorized for widgets.");
    expect(error.message).not.toContain("secret internal detail");
    expect(error.message).toContain("Dashboard: https://dash.example.com/");
  });

  it("prefers an indeterminate platform verdict over a slice error rule", () => {
    const classified = classifyUpstreamHttpError({
      ...provider,
      status: 404,
      body: { errors: [{ code: 7003 }, { code: 10007 }] },
      remediation: {
        ...remediation,
        errorCodes: { "10007": rule("resource_not_found", "check_input", "Widget not found.") },
      },
      classifyPlatformCode: ({ status, codes }) =>
        codes.includes(7003)
          ? {
              ...rule("unknown", "check_input", "Routing failure 7003."),
              confidence: "exact-code",
              httpStatus: status,
              codes,
              matchedCode: 7003,
              retryable: false,
              observerIndeterminate: true,
              requiredPermissions: [],
            }
          : undefined,
    });
    expect(classified).toMatchObject({ kind: "unknown", matchedCode: 7003, observerIndeterminate: true });
  });

  it.each([
    [504, true, "verify_state"],
    [408, true, "verify_state"],
    [504, false, "retry_later"],
  ])("HTTP %i with mayHaveMutated %s -> %s", (status, mayHaveMutated, action) => {
    expect(classifyUpstreamHttpError({ providerName: "Example", status, mayHaveMutated })).toMatchObject({
      kind: "upstream_transient",
      action,
      retryable: action === "retry_later",
      observerIndeterminate: true,
    });
  });

  const acme = { providerName: "Acme", routeTemplate: "/accounts/{account_id}/items" };

  it.each([
    [402, "payment_required", /Acme billing settings/i],
    [403, "missing_permission", /Acme account permissions/i],
  ])("HTTP %i without a dashboard origin gives no broken link", (status, kind, step) => {
    const result = classifyUpstreamHttpError({ ...acme, status });
    expect(result).toMatchObject({ kind, observerIndeterminate: true });
    expect(result.dashboardUrl).toBeUndefined();
    expect(result.steps.join(" ")).not.toContain("undefined");
    expect(result.steps.join(" ")).toMatch(step);
  });

  it("uses the enablement summary when a 403 has remediation but no dashboard origin", () => {
    const result = classifyUpstreamHttpError({
      ...acme,
      status: 403,
      slice: { id: "items", title: "Items" },
      remediation: { ...remediation, enablementSummary: "Enable Items on the account." },
    });
    expect(result.dashboardUrl).toBeUndefined();
    expect(result.steps.join(" ")).not.toContain("undefined");
    expect(result.steps.join(" ")).toContain("Enable Items on the account.");
  });

  it("keeps an exact 402 slice rule indeterminate", () => {
    const result = classifyUpstreamHttpError({
      ...acme,
      status: 402,
      body: { errors: [{ code: 40201 }] },
      remediation: {
        ...remediation,
        errorCodes: { "40201": rule("payment_required", "open_dashboard", "Paid plan required.") },
      },
    });
    expect(result).toMatchObject({ kind: "payment_required", observerIndeterminate: true });
  });

  it.each([10104, 9109])("keeps a 402 with permission code %i indeterminate", (code) => {
    const result = classify(402, "POST observability/telemetry/query", errors(code));
    expect(result).toMatchObject({ matchedCode: code, observerIndeterminate: true });
  });
});
