import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchRequestError,
  CloudflareResponseBodyReadError,
  CloudflareTransportError,
  createCloudflareClient,
  isConfirmedPermissionRefusal,
  isEligibleFor401TokenRefresh,
  orNullOnNotFound,
  scopeTo,
  type Api,
  type OperationOf,
} from "../src/cloudflare-client.js";
import { CloudflareUpstreamError } from "../src/metadata/remediation.js";
import { matchCloudflareOperationRoute } from "../src/metadata/remediation.js";
import { classifyUpstreamHttpError } from "../src/metadata/upstream-errors.js";
import { CF_SLICES } from "../src/metadata/routes.js";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const UUID = "11111111-2222-4333-8444-555555555555";
const DEPLOYMENTS = "/accounts/{account_id}/workers/scripts/{script_name}/deployments";
const WORKER = "/accounts/{account_id}/workers/workers/{worker_id}";
const WORKER_VERSIONS = "/accounts/{account_id}/workers/workers/{worker_id}/versions";
const WORKER_VERSION = "/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}";
const script = { path: { account_id: ACCOUNT, script_name: "edge" } };
const worker = { path: { account_id: ACCOUNT, worker_id: "edge-1" } };

const reader = createCloudflareClient("tok");
const writer = createCloudflareClient("tok", undefined, { mode: "write" });
const deploy = (client = writer) =>
  client.post(DEPLOYMENTS, {
    ...script,
    body: { strategy: "percentage", versions: [{ version_id: UUID, percentage: 100 }] },
  });

const stubFetch = (make: (request: Request) => Response | Promise<Response>) => {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => make(new Request(input, init)));
  vi.stubGlobal("fetch", mock);
  return mock;
};
/** Replies with a Cloudflare v4 success envelope; `fields` can override or add to it. */
const stubOk = (fields: object = {}) =>
  stubFetch(() => Response.json({ success: true, errors: [], messages: [], ...fields }));
const failure = (status: number, errors: readonly object[], headers?: Record<string, string>) =>
  Response.json({ success: false, errors, messages: [], result: null }, { status, ...(headers ? { headers } : {}) });
const stubFailure = (status: number, code: number, message = "upstream detail") =>
  stubFetch(() => failure(status, [{ code, message }]));

/** Returns what the call rejected with, failing if it resolved or threw something else. */
async function rejection<T extends Error>(
  call: Promise<unknown>,
  type: abstract new (...args: never[]) => T,
): Promise<T> {
  const error = await call.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(type);
  return error as T;
}
const upstream = (call: Promise<unknown>) => rejection(call, CloudflareUpstreamError);

/** Nests each code in the previous one's `error_chain`. */
const nestedErrors = (code: number, ...rest: number[]): Record<string, unknown> => ({
  code,
  message: "nested",
  ...(rest.length > 0 ? { error_chain: [nestedErrors(rest[0]!, ...rest.slice(1))] } : {}),
});

/** A client whose token calls are recorded; a forced refresh returns a different token. */
function trackedClient(options?: Parameters<typeof createCloudflareClient>[2]) {
  const tokenCalls: unknown[] = [];
  const client = createCloudflareClient(
    async (opts) => {
      tokenCalls.push(opts);
      return opts?.forceRefresh ? "fresh-token" : "stale-token";
    },
    undefined,
    options,
  );
  return { client, tokenCalls };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("requests", () => {
  it("sends Bearer auth to the scoped path and returns the envelope", async () => {
    const result = { id: "edge-1", name: "edge" };
    const fetchMock = stubFetch((request) => {
      expect(request.url).toBe(
        `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/workers/edge-1`,
      );
      expect(request.headers.get("authorization")).toBe("Bearer tok");
      return Response.json({ success: true, errors: [], messages: [], result });
    });
    const { data } = await scopeTo(reader, { [WORKER]: worker.path } as { [WORKER]: typeof worker.path }).get(WORKER);
    expect(data).toMatchObject({ success: true, result });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const typed: OperationOf<Api, "get", typeof WORKER>["response"] = data;
    expect(typed).toBe(data);
  });

  it("refuses a write unless the client was created in write mode", async () => {
    const fetchMock = stubOk({ result: { id: UUID } });
    await expect(deploy(reader)).rejects.toThrow(
      /Read-only Cloudflare API client refused POST/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    const { data } = await deploy();
    expect(data.result).toEqual({ id: UUID });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses a GET declared as a write in read mode", async () => {
    const fetchMock = stubOk({ result: {} });
    const path = WORKER.replace("{account_id}", ACCOUNT).replace("{worker_id}", "edge-1");
    vi.spyOn(matchCloudflareOperationRoute("GET", path)!, "access", "get").mockReturnValue("write");
    const error = await rejection(reader.get(WORKER, worker), CloudflarePreDispatchRequestError);
    expect(error.message).toContain("Read-only");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an undeclared operation before asking for a token", async () => {
    const fetchMock = stubOk({ result: [] });
    const { client, tokenCalls } = trackedClient({ mode: "write" });
    const undeclared = client as unknown as Record<string, (path: string, init: object) => Promise<unknown>>;
    for (const call of [
      undeclared["get"]!("/accounts/{account_id}/r2/buckets", script),
      undeclared["delete"]!(WORKER, worker),
      // Declared, but the generated types leave it out: telemetry has its own client.
      undeclared["post"]!("/accounts/{account_id}/workers/observability/telemetry/keys", script),
    ] as Promise<unknown>[]) {
      const error = await rejection(call, CloudflarePreDispatchRequestError);
      expect(error.message).toContain("does not declare it");
      expect(error.message).not.toContain(ACCOUNT);
    }
    expect(tokenCalls).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses maxResponseBytes %s before sending", async (maxResponseBytes) => {
    const fetchMock = stubOk();
    const client = createCloudflareClient("tok", undefined, { mode: "write", maxResponseBytes });
    await rejection(deploy(client), CloudflarePreDispatchRequestError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps path parameter values out of errors", async () => {
    const hidden = { worker_id: "my-sensitive-worker", version_id: "sk_live_path_secret" };
    const params = { path: { account_id: ACCOUNT, ...hidden } };
    stubFailure(404, 10007, hidden.version_id);
    const refused = await upstream(reader.get(WORKER_VERSION, params));
    const readOnly = await rejection(
      reader.post(WORKER_VERSIONS, { ...params, body: { main_module: "index.js" } as never }),
      CloudflarePreDispatchRequestError,
    );
    expect(refused.path).toBe(WORKER_VERSION);
    expect(readOnly.message).toContain(WORKER_VERSIONS);
    for (const text of [refused.message, refused.toAgentErrorMessage(), readOnly.message]) {
      for (const value of Object.values(hidden)) expect(text).not.toContain(value);
    }
  });

  it.each([
    ["/accounts", () => reader.get("/accounts")],
    [WORKER, () => reader.get(WORKER, worker)],
  ] as const)("names the route template for %s", async (template, call) => {
    stubFailure(429, 971);
    expect((await upstream(call())).classification.routeTemplate).toBe(template);
  });
});

describe("token refresh", () => {
  it("refreshes once and retries a read after a rejected token", async () => {
    const seen: (string | null)[] = [];
    stubFetch((request) => {
      seen.push(request.headers.get("authorization"));
      return seen.length === 1
        ? failure(401, [{ code: 10000, message: "Authentication error" }])
        : Response.json({ success: true, errors: [], messages: [], result: { id: "edge-1" } });
    });
    const { client, tokenCalls } = trackedClient();
    const { data } = await client.get(WORKER, worker);
    expect(data.result).toEqual({ id: "edge-1" });
    expect(seen).toEqual(["Bearer stale-token", "Bearer fresh-token"]);
    expect(tokenCalls).toEqual([{ forceRefresh: false }, { forceRefresh: true, staleToken: "stale-token" }]);
  });

  it("does not replay a write after a rejected token", async () => {
    const fetchMock = stubFailure(401, 10000);
    const { client, tokenCalls } = trackedClient({ mode: "write" });
    await upstream(deploy(client));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(tokenCalls).toEqual([{ forceRefresh: false }]);
  });

  const errors = (...codes: number[]) => () => failure(401, codes.map((code) => ({ code, message: "x" })));
  it.each<[string, () => Response, string]>([
    ["rate limit 971", errors(971), "rate_limited"],
    ["rate limit nested under 10000", () => failure(401, [nestedErrors(10000, 971)]), "rate_limited"],
    ["codes nested past the read limit", () => failure(401, [nestedErrors(10000, 1, 2, 3, 4, 9109)]), "authentication_failed"],
    ["routing failure 7000", errors(7000), "unknown"],
    ["routing failure 7003", errors(7003), "unknown"],
    ["an HTML page", () => new Response("<html>WAF 401</html>", { status: 401 }), "authentication_failed"],
    ["proxy JSON", () => Response.json({ error: "proxy auth" }, { status: 401 }), "authentication_failed"],
    ["an unknown code", errors(99999), "authentication_failed"],
    ["an unreadable error_chain", () => failure(401, [{ code: 10000, message: "x", error_chain: [null] }]), "authentication_failed"],
    ["permission refusal 9109", errors(9109), "missing_permission"],
    ["6003 with refusal 9109", errors(6003, 9109), "authentication_failed"],
    ["6003 with refusal 10023", errors(6003, 10023), "authentication_failed"],
  ])("does not refresh a 401 from %s", async (_label, respond, kind) => {
    const fetchMock = stubFetch(respond);
    const { client, tokenCalls } = trackedClient();
    const error = await upstream(client.get("/accounts", { query: { page: 1, per_page: 50 } }));
    expect(error.classification.kind).toBe(kind);
    expect(tokenCalls).toEqual([{ forceRefresh: false }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("treats a 401 with code 10023 on a write as a refusal", async () => {
    stubFailure(401, 10023);
    const error = await upstream(deploy());
    expect(error.classification).toMatchObject({
      kind: "missing_permission",
      confidence: "exact-code",
      matchedCode: 10023,
    });
    const body = (code: number) => ({ success: false, errors: [{ code, message: "x" }] });
    expect(isEligibleFor401TokenRefresh(body(10023), error.classification)).toBe(false);
    const forbidden = { ...error.classification, httpStatus: 403, kind: "authentication_failed", codes: [6003], matchedCode: 6003 } as const;
    expect(isEligibleFor401TokenRefresh(body(6003), forbidden)).toBe(false);
  });

  it("drops the token provider's own error", async () => {
    const client = createCloudflareClient(async () => {
      throw Object.assign(new Error("oauth_failed"), { description: "sensitive-provider-diagnostic" });
    });
    const error = await rejection(client.get("/accounts"), CloudflareAuthUnavailableError);
    expect(error.cause).toBeUndefined();
  });
});

describe("failed responses", () => {
  it("does not confirm a refusal when part of the error is unreadable", async () => {
    for (const [chain, confirmed] of [[[], true], [[null], false]] as const) {
      stubFetch(() => failure(403, [{ code: 10023, message: "x", error_chain: chain }]));
      const { classification } = await upstream(reader.get(WORKER, worker));
      expect(isConfirmedPermissionRefusal(classification)).toBe(confirmed);
    }
  });

  it("explains a permission refusal without the upstream message", async () => {
    stubFailure(403, 10023, "SECRET-RAW-DETAIL");
    const client = createCloudflareClient("tok", { slice: CF_SLICES["worker-script"], boundValues: script.path });
    const error = await upstream(client.get(WORKER, worker));
    expect(error.classification).toMatchObject({ httpStatus: 403, codes: [10023], kind: "missing_permission" });
    expect(error.toAgentErrorMessage()).toContain("dash.cloudflare.com");
    expect(error.toAgentErrorMessage()).not.toContain("SECRET-RAW-DETAIL");
  });

  it.each([
    ["Retry-After", () => "30", 30, 30],
    ["X-RateLimit-Reset", () => String(Math.floor(Date.now() / 1000) + 45), 43, 46],
  ])("reads the retry delay from %s", async (header, value, min, max) => {
    stubFetch(() => failure(429, [{ code: 971, message: "x" }], { [header]: value() }));
    const { classification } = await upstream(reader.get(WORKER, worker));
    expect(classification).toMatchObject({ httpStatus: 429, retryable: true });
    expect(classification.retryAfterSeconds).toBeGreaterThanOrEqual(min);
    expect(classification.retryAfterSeconds).toBeLessThanOrEqual(max);
  });

  it("treats a cf-mitigated 403 as a challenge, not a denial", async () => {
    stubFetch(() => new Response("<html>challenge</html>", { status: 403, headers: { "cf-mitigated": "challenge" } }));
    const error = await upstream(reader.get(DEPLOYMENTS, script));
    expect(error.interstitialChallenge).toBe(true);
    expect(error.classification).toMatchObject({
      kind: "upstream_transient",
      observerIndeterminate: true,
      retryable: true,
    });
  });

  it("explains a rollback refused over changed secrets instead of advising a retry", async () => {
    stubFailure(400, 10220, "secrets have changed: API_KEY");
    const error = await upstream(
      writer.post(DEPLOYMENTS, { ...script, body: { strategy: "percentage", versions: [] } }),
    );
    expect(String(error)).toMatch(/secrets have changed since it was deployed[\s\S]*Do not retry/);
    expect(String(error)).not.toMatch(/API_KEY|retry with valid parameters/);
  });

  it("asks to verify state after an unreadable write reply, but not after a rejection", async () => {
    const upload = () => writer.post(WORKER_VERSIONS, { ...worker, body: { main_module: "index.js" } as never });
    stubOk({ result: {} });
    const unreadable = await upstream(upload());
    expect(unreadable.classification).toMatchObject({ action: "verify_state", observerIndeterminate: true });
    expect(unreadable.explicitEnvelopeFailure).toBe(false);
    stubFetch(() => Response.json({ success: false, errors: [{ code: 99999, message: "x" }], messages: [] }));
    const rejected = await upstream(upload());
    expect(rejected.classification.action).toBe("check_input");
    expect(rejected.explicitEnvelopeFailure).toBe(true);
  });

  it.each([
    [true, false, { kind: "unknown", action: "verify_state", retryable: false, observerIndeterminate: true }],
    [true, true, { action: "check_input" }],
    [false, false, { action: "check_input" }],
  ])("classifies a bad 2xx (write %s, explicit failure %s)", (mayHaveMutated, explicitEnvelopeFailure, expected) => {
    const classified = classifyUpstreamHttpError({
      providerName: "Cloudflare",
      status: 200,
      body: { success: !explicitEnvelopeFailure, errors: [] },
      mayHaveMutated,
      explicitEnvelopeFailure,
    });
    expect(classified).toMatchObject(expected);
  });

  it("prefers a slice's permission rule over the platform's not-found verdict", () => {
    const classified = classifyUpstreamHttpError({
      providerName: "Cloudflare",
      status: 404,
      body: { success: false, errors: [{ code: 10023, message: "forbidden" }] },
      remediation: {
        dashboardPath: "/{account_id}/workers",
        requiredPermissions: ["Workers Scripts: Edit"],
        enablementSummary: "Enable Workers",
        enablementSteps: ["Open dashboard"],
        errorCodes: {
          "10023": {
            kind: "missing_permission",
            action: "reconnect_token",
            summary: "Missing permission 10023",
            steps: ["Reconnect"],
          },
        },
      },
      classifyPlatformCode: () => ({
        kind: "resource_not_found",
        action: "check_input",
        confidence: "exact-code",
        httpStatus: 404,
        codes: [10023],
        matchedCode: 10023,
        retryable: false,
        observerIndeterminate: false,
        summary: "Generic not found",
        steps: [],
        requiredPermissions: [],
      }),
    });
    expect(classified).toMatchObject({ kind: "missing_permission", matchedCode: 10023 });
  });

  it.each([
    ["read", reader, false],
    ["write", writer, true],
  ] as const)("hides transport details from a failed %s", async (mode, client, mayHaveMutated) => {
    stubFetch(() => {
      throw Object.assign(new Error(`fetch failed for ${ACCOUNT} with Bearer tok-secret`), { name: "TimeoutError" });
    });
    const call = mode === "read" ? client.get(WORKER, worker) : deploy(client);
    const error = await rejection(call, CloudflareTransportError);
    expect(error).toMatchObject({ failureKind: "timeout", mayHaveMutated });
    expect(error.message.includes("remote mutation outcome is unknown")).toBe(mayHaveMutated);
    expect(error.message).not.toMatch(new RegExp(`${ACCOUNT}|tok-secret`));
  });
});

describe("successful responses", () => {
  const ok = { success: true, errors: [], messages: [] };
  const id = { id: "edge" };
  it.each<[string, () => Response]>([
    ["success: false", () => Response.json({ ...ok, success: false, errors: [{ code: 9109, message: "RAW" }] })],
    ["a string success flag", () => Response.json({ ...ok, success: "true", result: id })],
    ["no success flag", () => Response.json({ result: id })],
    ["an array", () => Response.json(["not", "an", "object"])],
    ["a string", () => Response.json("plain-string")],
    ["HTML", () => new Response("<html>RAW</html>")],
    ["an empty 200", () => new Response(null)],
    ["a blank 200", () => new Response(" \n")],
    ["an empty 204", () => new Response(null, { status: 204 })],
    ["no result", () => Response.json(ok)],
    ["a null result", () => Response.json({ ...ok, result: null })],
    ["non-array errors", () => Response.json({ ...ok, errors: "bad", result: id })],
    ["non-array messages", () => Response.json({ ...ok, messages: "bad", result: id })],
  ])("rejects a settings read that returns %s", async (label, respond) => {
    stubFetch(respond);
    const error = await upstream(reader.get(WORKER, worker));
    expect(error.message + JSON.stringify(error.classification)).not.toContain("RAW");
    expect(error.explicitEnvelopeFailure).toBe(label === "success: false");
  });

  it("rejects invalid UTF-8", async () => {
    const [head, tail] = JSON.stringify({ ...ok, result: { id: "edge-1", name: "|" } }).split("|");
    stubFetch(() => new Response(new Blob([head!, new Uint8Array([0x80]), tail!])));
    await upstream(reader.get(WORKER, worker));
  });

  it("reports an interrupted write reply without the stream's error", async () => {
    stubFetch(
      () => new Response(new ReadableStream({ start: (controller) => controller.error(new Error("RAW_STREAM")) })),
    );
    const error = await rejection(
      deploy(),
      CloudflareResponseBodyReadError,
    );
    expect(error).toMatchObject({ status: 200, method: "POST", path: DEPLOYMENTS });
    expect(error.message).not.toMatch(new RegExp(`${ACCOUNT}|RAW_STREAM`));
    expect(error.cause).toBeUndefined();
  });

  type Call = () => Promise<{ data: { result?: unknown } }>;
  const user: Call = () => reader.get("/user");
  // `undefined` stands for a reply that leaves `result` out.
  it.each<[string, Call, good: unknown[], bad: unknown[]]>([
    ["accounts", () => reader.get("/accounts"), [undefined, []], [null, {}]],
    ["user", user, [undefined, { id: "user-123" }], [null, "wrong", {}, { id: "" }]],
    ["worker", () => reader.get(WORKER, worker), [{ id: "edge-1" }], [undefined, null, false, [], {}]],
    ["worker versions", () => reader.get(WORKER_VERSIONS, worker), [[]], [undefined, {}]],
    ["deployments", () => reader.get(DEPLOYMENTS, script), [{ deployments: [] }], [{}, { deployments: "bad" }]],
    ["a new deployment", () => deploy(), [{ id: UUID }], [{}, { id: "" }, { id: "not-a-uuid" }, { id: 123 }]],
    [
      "a worker version",
      () => reader.get(WORKER_VERSION, { path: { ...worker.path, version_id: UUID } }),
      [{ id: UUID }],
      ["text", {}, { id: "latest" }],
    ],
  ])("validates the result of %s", async (_label, call, good, bad) => {
    for (const result of good) {
      stubOk({ result });
      expect((await call()).data.result).toEqual(result);
    }
    for (const result of bad) {
      stubOk({ result });
      await upstream(call());
    }
  });
});

describe("orNullOnNotFound", () => {
  const lookup = (client = reader) => orNullOnNotFound(() => client.get(WORKER, worker));

  it("returns null only for a code that proves this route's resource is absent", async () => {
    stubFailure(404, 10007);
    await expect(lookup()).resolves.toBeNull();
    for (const code of [7000, 7003, 99999, 100146]) {
      stubFailure(404, code);
      await upstream(lookup());
    }
    stubFailure(400, 10007);
    await upstream(lookup());
  });

  it("reads the code beside a replacement character that Cloudflare really sent", async () => {
    stubFailure(404, 10007, "not found: \uFFFD");
    await expect(lookup()).resolves.toBeNull();
  });

  it("does not trust a body the decoder had to repair", async () => {
    const [head, tail] = JSON.stringify({ success: false, errors: [{ code: 10007, message: "|" }] }).split("|");
    stubFetch(() => new Response(new Blob([head!, new Uint8Array([0xff]), tail!]), { status: 404 }));
    await upstream(lookup());
  });

  it("reads a Worker that has no versions as empty instead of failing", async () => {
    stubOk({ errors: null, messages: null, result: [] });
    const { data } = await reader.get(WORKER_VERSIONS, worker);
    expect(data).toEqual({ success: true, errors: [], messages: [], result: [] });
    for (const code of [10071, 10222]) {
      stubFailure(404, code);
      const latest = { path: { ...worker.path, version_id: "latest" } };
      await expect(orNullOnNotFound(() => reader.get(WORKER_VERSION, latest))).resolves.toBeNull();
      // The same code on a route without a version proves nothing about that resource.
      await upstream(lookup());
    }
  });

  it("silences the warning only for a confirmed absence", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const quiet = createCloudflareClient("tok", undefined, { suppressNotFoundWarn: true });
    stubFailure(404, 10007);
    await upstream(quiet.get(WORKER, worker));
    expect(warn).not.toHaveBeenCalled();

    stubFetch(() => new Response("Not Found", { status: 404 }));
    await upstream(quiet.get(WORKER, worker));
    expect(warn).toHaveBeenCalledTimes(1);
    stubFailure(404, 100146);
    await upstream(lookup(quiet));
    expect(warn).toHaveBeenCalledTimes(2);

    for (const [code, kind] of [[7003, "unknown"], [9109, "missing_permission"], [10023, "missing_permission"]] as const) {
      stubFetch(() => failure(404, [{ code: 10007, message: "x" }, { code, message: "x" }]));
      warn.mockClear();
      expect((await upstream(lookup(quiet))).classification.kind).toBe(kind);
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ method: "GET", path: WORKER }));
    }
  });
});
