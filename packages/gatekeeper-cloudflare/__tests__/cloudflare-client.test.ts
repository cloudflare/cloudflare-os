import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchRequestError,
  CloudflareResponseBodyReadError,
  CloudflareTransportError,
  createCloudflareClient,
  isEligibleFor401ErrorRefresh,
  isEligibleFor401TokenRefresh,
  orNullOnNotFound,
  scopeTo,
  type Api,
  type OperationOf,
} from "../src/cloudflare-client.js";
import { CF_OPERATIONS, CF_SLICES } from "../src/metadata/generated/cf-catalog.js";
import { CloudflareUpstreamError } from "../src/metadata/remediation.js";
import { classifyUpstreamHttpError } from "../src/metadata/upstream-errors.js";
import { runCloudflareMutation } from "../src/platform-api.js";
const TEST_ACCT = "0123456789abcdef0123456789abcdef";
const cfErrResp = (
  status: number,
  errors: ReadonlyArray<Record<string, unknown>>,
) => Response.json({ success: false, errors }, { status });
const stubFetchResp = (make: () => Response) => {
  const mock = vi.fn(async () => make());
  vi.stubGlobal("fetch", mock);
  return mock;
};

describe("cloudflare-client (OpenAPI typed HTTP client)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  it("preserves Cloudflare v4 envelope responses and injects Bearer auth", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      expect(req.url).toBe(
        "https://api.cloudflare.com/client/v4/accounts/acct-1/workers/scripts/edge/settings",
      );
      expect(req.headers.get("authorization")).toBe("Bearer test-token");
      return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          messages: [],
          result: {
            compatibility_date: "2026-01-01",
            compatibility_flags: ["nodejs_compat"],
            bindings: [{ name: "API_KEY", type: "secret_text" }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = scopeTo(createCloudflareClient("test-token"), {
      "/accounts/{account_id}/workers/scripts/{script_name}/settings": {
        account_id: "acct-1",
        script_name: "edge",
      },
    });
    const { data } = await client.get(
      "/accounts/{account_id}/workers/scripts/{script_name}/settings",
    );
    expect(data.success).toBe(true);
    expect(data.result.compatibility_date).toBe("2026-01-01");
    expect(data.result.compatibility_flags).toEqual(["nodejs_compat"]);
    expect(data.result.bindings).toEqual([{ name: "API_KEY", type: "secret_text" }]);

    // Compile-time check that OperationOf resolves the emitted OpenAPI shape
    const _opCheck: OperationOf<
      Api,
      "get",
      "/accounts/{account_id}/workers/scripts/{script_name}/settings"
    >["response"] = data;
    expect(_opCheck.result.compatibility_date).toBe("2026-01-01");
  });

  it("preserves HTTP status, Cloudflare error code, Layer-2 remediation, and Retry-After without leaking raw messages", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 10023, message: "SECRET-RAW-UPSTREAM-DETAIL-DO-NOT-LEAK" }],
            result: null,
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = createCloudflareClient("test-token", {
      slice: CF_SLICES["worker-script"],
      boundValues: { account_id: "0123456789abcdef0123456789abcdef", script_name: "edge" },
    });
    try {
      await client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
        path: { account_id: "0123456789abcdef0123456789abcdef", script_name: "edge" },
      });
      expect.unreachable("expected CloudflareUpstreamError");
    } catch (err) {
      expect(err).toBeInstanceOf(CloudflareUpstreamError);
      const cfErr = err as CloudflareUpstreamError;
      expect(cfErr.classification.httpStatus).toBe(403);
      expect(cfErr.classification.codes).toContain(10023);
      expect(cfErr.classification.kind).toBe("missing_permission");
      expect(cfErr.toAgentErrorMessage()).not.toContain("SECRET-RAW-UPSTREAM-DETAIL-DO-NOT-LEAK");
      expect(cfErr.toAgentErrorMessage()).toContain("dash.cloudflare.com");
    }

    // Verify Retry-After propagation on HTTP 429 rate-limited responses
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ success: false, errors: [{ code: 971, message: "Rate limited" }] }),
            { status: 429, headers: { "content-type": "application/json", "retry-after": "30" } },
          ),
      ),
    );
    try {
      await client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
        path: { account_id: "0123456789abcdef0123456789abcdef", script_name: "edge" },
      });
      expect.unreachable("expected CloudflareUpstreamError on 429");
    } catch (err) {
      expect(err).toBeInstanceOf(CloudflareUpstreamError);
      const cfErr = err as CloudflareUpstreamError;
      expect(cfErr.classification.httpStatus).toBe(429);
      expect(cfErr.classification.retryAfterSeconds).toBe(30);
      expect(cfErr.classification.retryable).toBe(true);
    }

    // Verify X-RateLimit-Reset fallback on HTTP 429 when Retry-After is absent
    const futureResetEpoch = Math.floor(Date.now() / 1000) + 45;
    vi.stubGlobal(
      "fetch",
      vi.fn(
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
      ),
    );
    try {
      await client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
        path: { account_id: "0123456789abcdef0123456789abcdef", script_name: "edge" },
      });
      expect.unreachable("expected CloudflareUpstreamError on 429 with X-RateLimit-Reset");
    } catch (err) {
      expect(err).toBeInstanceOf(CloudflareUpstreamError);
      const cfErr = err as CloudflareUpstreamError;
      expect(cfErr.classification.httpStatus).toBe(429);
      expect(cfErr.classification.retryAfterSeconds).toBeGreaterThanOrEqual(43);
      expect(cfErr.classification.retryAfterSeconds).toBeLessThanOrEqual(46);
      expect(cfErr.classification.retryable).toBe(true);
    }
  });

  it("rejects non-true success, non-object JSON, invalid JSON, empty bodies, and missing result on 200 responses", async () => {
    const SECRET = "RAW-SECRET-200-ERROR-9109";

    // 1. success: false with HTTP 200
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              success: false,
              errors: [{ code: 9109, message: SECRET }],
              result: null,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    const client = createCloudflareClient("test-token");
    await expect(
      client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
        path: { account_id: "acct-1", script_name: "edge" },
      }),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);

    // 2. Non-boolean / missing success ("success": "true" or {})
    for (const payload of [
      { success: "true", result: { id: "acct-1" } },
      { result: { id: "acct-1" } },
      ["not", "an", "object"],
      "plain-string",
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify(payload), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        ),
      );
      await expect(
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
          path: { account_id: "acct-1", script_name: "edge" },
        }),
      ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    }

    // 3. Invalid JSON on 200 must throw CloudflareUpstreamError without leaking raw text
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(`<html>${SECRET}</html>`, {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
      ),
    );
    let invalidJsonErr: unknown;
    try {
      await client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
        path: { account_id: "acct-1", script_name: "edge" },
      });
    } catch (err) {
      invalidJsonErr = err;
    }
    expect(invalidJsonErr).toBeInstanceOf(CloudflareUpstreamError);
    expect((invalidJsonErr as CloudflareUpstreamError).toAgentErrorMessage()).not.toContain(SECRET);
    expect(
      JSON.stringify((invalidJsonErr as CloudflareUpstreamError).classification),
    ).not.toContain(SECRET);

    // 4. Empty 200 and 204 bodies are rejected when the route is not in NO_BODY_ROUTE_PATTERNS
    for (const status of [200, 204]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status })),
      );
      await expect(
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
          path: { account_id: "acct-1", script_name: "edge" },
        }),
      ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    }

    // 5. Missing/non-array errors/messages or missing/null result on a route that requires result is rejected
    for (const payload of [
      { success: true, errors: [], messages: [] },
      { success: true, errors: [], messages: [], result: null },
      { success: true, result: { id: "edge" }, errors: "bad", messages: null },
      { success: true, result: { id: "edge" } },
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify(payload), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        ),
      );
      await expect(
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
          path: { account_id: "acct-1", script_name: "edge" },
        }),
      ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    }

    // 5b. Unexpected non-null result on nullable DELETE routes is rejected
    const strictWriteClient = createCloudflareClient("test-token", undefined, { mode: "write" });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ success: true, errors: [], messages: [], result: { bogus: true } }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          ),
      ),
    );
    await expect(
      strictWriteClient.delete(
        "/accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
        { path: { account_id: "acct-1", script_name: "edge", secret_name: "API_KEY" } },
      ),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    await expect(
      strictWriteClient.delete("/accounts/{account_id}/workers/workers/{worker_id}", {
        path: { account_id: "acct-1", worker_id: "w-1" },
      }),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);

    // 5c. Empty 204/200 on DELETE routes honors maxResponseBytes on upstream bytes only (not synthesized envelope)
    const tinyCapWriteClient = createCloudflareClient("test-token", undefined, {
      mode: "write",
      maxResponseBytes: 16,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    const tinyCapDel = await tinyCapWriteClient.delete(
      "/accounts/{account_id}/workers/scripts/{script_name}",
      { path: { account_id: "acct-1", script_name: "edge" } },
    );
    expect(tinyCapDel.status).toBe(204);
    expect(tinyCapDel.data).toEqual({ success: true, errors: [], messages: [], result: null });

    // 6. Null or absent result is accepted on DELETE routes declared in NULL_OR_ABSENT_RESULT_ROUTE_PATTERNS
    const writeClient = createCloudflareClient("test-token", undefined, { mode: "write" });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ success: true, errors: [], messages: [], result: null }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    const delSecret = await writeClient.delete(
      "/accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
      { path: { account_id: "acct-1", script_name: "edge", secret_name: "API_KEY" } },
    );
    expect(delSecret.data.success).toBe(true);
    expect(delSecret.data.result).toBeNull();

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ success: true, errors: [], messages: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    const delWorker = await writeClient.delete(
      "/accounts/{account_id}/workers/workers/{worker_id}",
      {
        path: { account_id: "acct-1", worker_id: "edge" },
      },
    );
    expect(delWorker.data.success).toBe(true);
  });

  it("types GET and PUT /secrets responses as metadata-only while keeping text on PUT request body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              success: true,
              errors: [],
              messages: [],
              result: { name: "API_KEY", type: "secret_text" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    const writeClient = createCloudflareClient("test-token", undefined, { mode: "write" });
    const putResp = await writeClient.put(
      "/accounts/{account_id}/workers/scripts/{script_name}/secrets",
      {
        path: { account_id: "acct-1", script_name: "edge" },
        body: { name: "API_KEY", type: "secret_text", text: "super-secret-value" },
      },
    );
    expect(putResp.data.result).toEqual({ name: "API_KEY", type: "secret_text" });

    // Compile-time check: secret metadata response omits write-only "text"
    type PutSecretResult = NonNullable<
      OperationOf<
        Api,
        "put",
        "/accounts/{account_id}/workers/scripts/{script_name}/secrets"
      >["response"]["result"]
    >;
    type GetSecretItem = NonNullable<
      OperationOf<
        Api,
        "get",
        "/accounts/{account_id}/workers/scripts/{script_name}/secrets"
      >["response"]["result"]
    >[number];
    type KeysOfUnion<T> = T extends unknown ? keyof T : never;
    type WriteOnlySecretFields = "text" | "key_base64" | "key_jwk";
    type AssertPutNoWriteOnly = [PutSecretResult] extends [never]
      ? never
      : Extract<KeysOfUnion<PutSecretResult>, WriteOnlySecretFields> extends never
        ? true
        : never;
    type AssertGetNoWriteOnly = [GetSecretItem] extends [never]
      ? never
      : Extract<KeysOfUnion<GetSecretItem>, WriteOnlySecretFields> extends never
        ? true
        : never;
    const _noPutWriteOnly: AssertPutNoWriteOnly = true;
    const _noGetWriteOnly: AssertGetNoWriteOnly = true;
    expect(_noPutWriteOnly).toBe(true);
    expect(_noGetWriteOnly).toBe(true);
  });

  it("accepts omitted result on optional-collection GET routes while still rejecting result: null (1397-P15-1)", async () => {
    const readClient = createCloudflareClient("test-token");

    // GET /accounts with omitted result
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ success: true, errors: [], messages: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const emptyAccounts = await readClient.get("/accounts", { query: { page: 1, per_page: 50 } });
    expect(emptyAccounts.data.success).toBe(true);
    expect(emptyAccounts.data.result).toBeUndefined();

    // GET /accounts/{account_id}/workers/scripts/{script_name}/secrets with omitted result
    const emptySecrets = await readClient.get(
      "/accounts/{account_id}/workers/scripts/{script_name}/secrets",
      { path: { account_id: "acct-1", script_name: "edge" } },
    );
    expect(emptySecrets.data.success).toBe(true);
    expect(emptySecrets.data.result).toBeUndefined();

    // result: null is still rejected on both routes
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ success: true, errors: [], messages: [], result: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(
      readClient.get("/accounts", { query: { page: 1, per_page: 50 } }),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    await expect(
      readClient.get("/accounts/{account_id}/workers/scripts/{script_name}/secrets", {
        path: { account_id: "acct-1", script_name: "edge" },
      }),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);
  });

  it("marks HTTP 200 success:false envelopes as explicitEnvelopeFailure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              success: false,
              errors: [{ code: 9109, message: "Unauthorized to access requested resource" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    const client = createCloudflareClient("test-token");
    let caught: unknown;
    try {
      await client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
        path: { account_id: "acct-1", script_name: "edge" },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CloudflareUpstreamError);
    expect((caught as CloudflareUpstreamError).explicitEnvelopeFailure).toBe(true);
  });

  it("forces a single token refresh and retries on HTTP 401", async () => {
    const seenAuth: string[] = [];
    const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(
          init?.headers ?? (input instanceof Request ? input.headers : undefined),
        );
        const auth = headers.get("Authorization") ?? "";
        seenAuth.push(auth);
        if (auth === "Bearer stale-token") {
          return new Response(
            JSON.stringify({
              success: false,
              errors: [{ code: 10000, message: "Authentication error" }],
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            messages: [],
            result: { compatibility_date: "2026-04-01", bindings: [] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const client = scopeTo(
      createCloudflareClient(
        async (opts) => {
          tokenCalls.push(opts);
          return opts?.forceRefresh ? "fresh-token" : "stale-token";
        },
        {
          slice: CF_SLICES["worker-script"],
          boundValues: { account_id: "0123456789abcdef0123456789abcdef", script_name: "edge" },
        },
      ),
      {
        "/accounts/{account_id}/workers/scripts/{script_name}/settings": {
          account_id: "0123456789abcdef0123456789abcdef",
          script_name: "edge",
        },
      },
    );

    const { data } = await client.get(
      "/accounts/{account_id}/workers/scripts/{script_name}/settings",
    );
    expect(data.result.compatibility_date).toBe("2026-04-01");
    expect(seenAuth).toEqual(["Bearer stale-token", "Bearer fresh-token"]);
    expect(tokenCalls).toEqual([
      { forceRefresh: false },
      { forceRefresh: true, staleToken: "stale-token" },
    ]);
  });

  it("enforces read-only mode by default and allows mutations only in write mode", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        success: true,
        errors: [],
        messages: [],
        result: { enabled: true, previews_enabled: false },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const readClient = createCloudflareClient("test-token");
    await expect(
      readClient.post("/accounts/{account_id}/workers/scripts/{script_name}/subdomain", {
        path: { account_id: "acct-1", script_name: "edge" },
        body: { enabled: true },
      }),
    ).rejects.toThrow(/Read-only Cloudflare API client refused POST/);
    expect(fetchMock).not.toHaveBeenCalled();

    const writeClient = createCloudflareClient("test-token", undefined, { mode: "write" });
    const { data } = await writeClient.post(
      "/accounts/{account_id}/workers/scripts/{script_name}/subdomain",
      {
        path: { account_id: "acct-1", script_name: "edge" },
        body: { enabled: true },
      },
    );
    expect(data.result.enabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  

  

  it("omits caller-supplied path parameter values from CloudflareUpstreamError and read-only refusal messages (1397-P2-1)", async () => {
    const LEAKED_SECRET_NAME = "sk_live_path_secret_987654";
    const LEAKED_SCRIPT_NAME = "my-sensitive-worker-name";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { success: false, errors: [{ code: 10007, message: LEAKED_SECRET_NAME }], result: null },
          { status: 404 },
        ),
      ),
    );

    const writeClient = createCloudflareClient("test-token", undefined, { mode: "write" });
    let upstreamErr: unknown;
    try {
      await writeClient.delete(
        "/accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
        {
          path: {
            account_id: "0123456789abcdef0123456789abcdef",
            script_name: LEAKED_SCRIPT_NAME,
            secret_name: LEAKED_SECRET_NAME,
          },
        },
      );
    } catch (err) {
      upstreamErr = err;
    }
    expect(upstreamErr).toBeInstanceOf(CloudflareUpstreamError);
    const cfErr = upstreamErr as CloudflareUpstreamError;
    expect(cfErr.path).toBe("/accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}");
    expect(cfErr.message).not.toContain(LEAKED_SECRET_NAME);
    expect(cfErr.message).not.toContain(LEAKED_SCRIPT_NAME);
    expect(cfErr.toAgentErrorMessage()).not.toContain(LEAKED_SECRET_NAME);
    expect(cfErr.toAgentErrorMessage()).not.toContain(LEAKED_SCRIPT_NAME);

    const readClient = createCloudflareClient("test-token");
    let refusalErr: unknown;
    try {
      await readClient.delete(
        "/accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
        {
          path: {
            account_id: "0123456789abcdef0123456789abcdef",
            script_name: LEAKED_SCRIPT_NAME,
            secret_name: LEAKED_SECRET_NAME,
          },
        },
      );
    } catch (err) {
      refusalErr = err;
    }
    expect(refusalErr).toBeInstanceOf(Error);
    expect((refusalErr as Error).message).toContain(
      "/accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
    );
    expect((refusalErr as Error).message).not.toContain(LEAKED_SECRET_NAME);
    expect((refusalErr as Error).message).not.toContain(LEAKED_SCRIPT_NAME);
  });

  it("does not force-refresh on rate-limited 971, routing failure 7000/7003, or non-provider HTTP 401", async () => {
    const cases: ReadonlyArray<readonly [string, () => Response, string]> = [
      ["rate-limit 971", () => cfErrResp(401, [{ code: 971, message: "Rate limit exceeded" }]), "rate_limited"],
      [
        "nested rate-limit 971 under 10000",
        () =>
          cfErrResp(401, [
            { code: 10000, message: "Authentication error", error_chain: [{ code: 971, message: "Rate limit exceeded" }] },
          ]),
        "rate_limited",
      ],
      ["routing failure 7000", () => cfErrResp(401, [{ code: 7000, message: "No route for that URI" }]), "unknown"],
      ["routing failure 7003", () => cfErrResp(401, [{ code: 7003, message: "Could not route" }]), "unknown"],
      ["non-JSON WAF HTML 401", () => new Response("<html>WAF 401</html>", { status: 401 }), "authentication_failed"],
      ["unrelated proxy JSON 401", () => Response.json({ error: "proxy auth required" }, { status: 401 }), "authentication_failed"],
      ["unknown numeric code 401", () => cfErrResp(401, [{ code: 99999, message: "Unclassified error" }]), "authentication_failed"],
      ["exact-code permission refusal 9109 on 401", () => cfErrResp(401, [{ code: 9109, message: "Unauthorized" }]), "missing_permission"],
      ["mixed 6003 + permission refusal 9109 on 401", () => cfErrResp(401, [{ code: 6003, message: "Invalid request headers" }, { code: 9109, message: "Unauthorized" }]), "authentication_failed"],
      ["mixed 6003 + permission refusal 10023 on 401", () => cfErrResp(401, [{ code: 6003, message: "Invalid request headers" }, { code: 10023, message: "Forbidden" }]), "authentication_failed"],
    ];

    for (const [label, makeResponse, expectedKind] of cases) {
      const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
      const fetchMock = stubFetchResp(makeResponse);
      const client = createCloudflareClient(async (opts) => {
        tokenCalls.push(opts);
        return opts?.forceRefresh ? "refreshed-token" : "initial-token";
      });
      const caught = await client
        .get("/accounts", { query: { page: 1, per_page: 50 } })
        .then(() => null, (e) => e);
      expect(caught, label).toBeInstanceOf(CloudflareUpstreamError);
      expect((caught as CloudflareUpstreamError).classification.kind, label).toBe(expectedKind);
      expect(isEligibleFor401ErrorRefresh(caught), label).toBe(false);
      expect(tokenCalls, label).toEqual([{ forceRefresh: false }]);
      expect(fetchMock, label).toHaveBeenCalledTimes(1);
    }
  });

  it("does not turn HTTP 404 routing failures 7000/7003 into null in orNullOnNotFound (1397-P11-2)", async () => {
    const client = createCloudflareClient("tok");
    const getSettings = () =>
      orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
          path: { account_id: TEST_ACCT, script_name: "edge" },
        }),
      );
    for (const routingCode of [7000, 7003]) {
      stubFetchResp(() => cfErrResp(404, [{ code: routingCode, message: "No route for the URI" }]));
      await expect(getSettings()).rejects.toBeInstanceOf(CloudflareUpstreamError);
    }

    // Unrecognized numeric code on HTTP 404 is indeterminate and must NOT return null
    stubFetchResp(() => cfErrResp(404, [{ code: 99999, message: "Proxy not found" }]));
    await expect(
      orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/workers/{worker_id}", {
          path: { account_id: TEST_ACCT, worker_id: "11111111-2222-3333-4444-555555555555" },
        }),
      ),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);

    // Definitive 404/10007 still returns null
    stubFetchResp(() => cfErrResp(404, [{ code: 10007, message: "Script not found" }]));
    expect(await getSettings()).toBeNull();
  });

  it("does not refresh or replay DELETE Worker refused with HTTP 401 code 10023", async () => {
    const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
    const fetchMock = vi.fn(async () =>
      Response.json(
        { success: false, errors: [{ code: 10023, message: "Authentication error" }] },
        { status: 401 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = createCloudflareClient(
      async (opts) => {
        tokenCalls.push(opts);
        return opts?.forceRefresh ? "refreshed-token" : "initial-token";
      },
      undefined,
      { mode: "write" },
    );

    let caught: unknown;
    try {
      await client.delete("/accounts/{account_id}/workers/workers/{worker_id}", {
        path: {
          account_id: "0123456789abcdef0123456789abcdef",
          worker_id: "11111111-2222-3333-4444-555555555555",
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(CloudflareUpstreamError);
    const cfErr = caught as CloudflareUpstreamError;
    expect(cfErr.classification.kind).toBe("missing_permission");
    expect(cfErr.classification.confidence).toBe("exact-code");
    expect(cfErr.classification.matchedCode).toBe(10023);
    expect(isEligibleFor401ErrorRefresh(cfErr)).toBe(false);
    expect(
      isEligibleFor401TokenRefresh(
        { success: false, errors: [{ code: 10023, message: "Authentication error" }] },
        cfErr.classification,
      ),
    ).toBe(false);
    expect(
      isEligibleFor401TokenRefresh(
        { success: false, errors: [{ code: 6003, message: "Invalid request headers" }] },
        { ...cfErr.classification, httpStatus: 403, kind: "authentication_failed", codes: [6003], matchedCode: 6003 },
      ),
    ).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(tokenCalls).toEqual([{ forceRefresh: false }]);
  });

  it("wraps interrupted 2xx response body streams in CloudflareResponseBodyReadError with sanitized path and status", async () => {
    const acct = "0123456789abcdef0123456789abcdef";
    const rawSecretError = "RAW_STREAM_FAILURE_SECRET_CANARY";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const brokenStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error(rawSecretError));
          },
        });
        return new Response(brokenStream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const client = createCloudflareClient("tok", undefined, { mode: "write" });
    const caught = await client
      .post("/accounts/{account_id}/workers/workers", {
        path: { account_id: acct },
        body: { name: "edge" },
      })
      .then(
        () => null,
        (e) => e,
      );
    expect(caught).toBeInstanceOf(CloudflareResponseBodyReadError);
    const readErr = caught as CloudflareResponseBodyReadError;
    expect(readErr.status).toBe(200);
    expect(readErr.method).toBe("POST");
    expect(readErr.path).toBe("/accounts/{account_id}/workers/workers");
    expect(readErr.message).not.toContain(acct);
    expect(readErr.message).not.toContain(rawSecretError);
    expect(readErr.cause).toBeUndefined();

    for (const [isAccounts, expectedTemplate] of [
      [true, "/accounts"],
      [false, "/accounts/{account_id}/workers/scripts"],
    ] as const) {
      stubFetchResp(() => cfErrResp(429, [{ code: 971, message: "Rate limited" }]));
      const err429 = await (
        isAccounts
          ? client.get("/accounts")
          : client.get("/accounts/{account_id}/workers/scripts", { path: { account_id: acct } })
      ).then(() => null, (e) => e);
      expect(err429).toBeInstanceOf(CloudflareUpstreamError);
      expect((err429 as CloudflareUpstreamError).classification.routeTemplate).toBe(expectedTemplate);
    }

    // Required-array Worker list routes reject non-array or missing results while accepting []
    const workerListCalls = [
      () => client.get("/accounts/{account_id}/workers/scripts", { path: { account_id: acct } }),
      () => client.get("/accounts/{account_id}/workers/workers", { path: { account_id: acct } }),
      () => client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions", { path: { account_id: acct, worker_id: "11111111-2222-3333-4444-555555555555" } }),
    ];
    for (const call of workerListCalls) {
      for (const badBody of [{ success: true, errors: [], messages: [], result: {} }, { success: true, errors: [], messages: [] }]) {
        stubFetchResp(() => Response.json(badBody, { status: 200 }));
        await expect(call()).rejects.toBeInstanceOf(CloudflareUpstreamError);
      }
      stubFetchResp(() => Response.json({ success: true, errors: [], messages: [], result: [] }, { status: 200 }));
      expect((await call()).data.result).toEqual([]);
    }
  });

  it("rejects deployment creation acknowledgements missing a canonical UUID and treats cf-mitigated challenges as indeterminate (1397-P21-1, 1397-P21-2)", async () => {
    const acct = "0123456789abcdef0123456789abcdef";
    const client = createCloudflareClient("tok", undefined, { mode: "write" });

    for (const badResult of [{}, { id: "" }, { id: "not-a-uuid" }, { id: 123 }]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({ success: true, errors: [], messages: [], result: badResult }, { status: 200 }),
        ),
      );
      await expect(
        client.post(
          "/accounts/{account_id}/workers/scripts/{script_name}/deployments",
          {
            path: { account_id: acct, script_name: "edge" },
            body: {
              strategy: "percentage",
              versions: [{ version_id: "11111111-2222-4333-8444-555555555555", percentage: 100 }],
            },
          },
        ),
      ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    }

    const validDeploymentId = "22222222-3333-4444-8555-666666666666";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          {
            success: true,
            errors: [],
            messages: [],
            result: {
              id: validDeploymentId,
              strategy: "percentage",
              versions: [{ version_id: "11111111-2222-4333-8444-555555555555", percentage: 100 }],
            },
          },
          { status: 200 },
        ),
      ),
    );
    const created = await client.post(
      "/accounts/{account_id}/workers/scripts/{script_name}/deployments",
      {
        path: { account_id: acct, script_name: "edge" },
        body: {
          strategy: "percentage",
          versions: [{ version_id: "11111111-2222-4333-8444-555555555555", percentage: 100 }],
        },
      },
    );
    expect(created.data.result?.id).toBe(validDeploymentId);

    // HTTP 403 with `cf-mitigated: challenge` is an edge interstitial, not a confirmed permission denial.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response("<html>challenge</html>", {
          status: 403,
          headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
        }),
      ),
    );
    const challengeErr = await client
      .get("/accounts/{account_id}/workers/scripts/{script_name}/deployments", {
        path: { account_id: acct, script_name: "edge" },
      })
      .then(
        () => null,
        (e) => e,
      );
    expect(challengeErr).toBeInstanceOf(CloudflareUpstreamError);
    const typed = challengeErr as CloudflareUpstreamError;
    expect(typed.classification.kind).toBe("upstream_transient");
    expect(typed.classification.observerIndeterminate).toBe(true);
    expect(typed.classification.retryable).toBe(true);
    expect(typed.interstitialChallenge).toBe(true);
  });

  it("enforces routing-failure precedence, maxResponseBytes, array result, write-mode 401, optional identity result, and not-found warn suppression", async () => {
    const acct = "0123456789abcdef0123456789abcdef";
    const scriptPath = { path: { account_id: acct, script_name: "edge" } };
    const client = createCloudflareClient("tok");
    const suppressed = createCloudflareClient("tok", undefined, { suppressNotFoundWarn: true });

    // 1. 404 carrying 10007 + routing code 7003 or permission refusal 9109/10023 is not absent and not suppressed
    for (const [extraCode, expectedKind] of [[7003, "unknown"], [9109, "missing_permission"], [10023, "missing_permission"]] as const) {
      const warn404 = vi.spyOn(console, "warn").mockImplementation(() => {});
      stubFetchResp(() => cfErrResp(404, [{ code: 10007, message: "Not found" }, { code: extraCode, message: "Denied" }]));
      const err404 = await orNullOnNotFound(() => suppressed.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", scriptPath)).catch((e: unknown) => e);
      expect(err404).toBeInstanceOf(CloudflareUpstreamError);
      expect((err404 as CloudflareUpstreamError).classification.kind).toBe(expectedKind);
      expect(warn404).toHaveBeenCalledWith(expect.objectContaining({ method: "GET", path: "/accounts/{account_id}/workers/scripts/{script_name}/settings" }));
      warn404.mockRestore();
    }

    // 2. Invalid maxResponseBytes fails pre-dispatch without calling fetch
    const neverFetch = vi.fn();
    vi.stubGlobal("fetch", neverFetch);
    for (const badLimit of [0, -1, 1.5, Number.NaN]) {
      const badClient = createCloudflareClient("tok", undefined, { mode: "write", maxResponseBytes: badLimit });
      await expect(badClient.post("/accounts/{account_id}/workers/workers", { path: { account_id: acct }, body: { name: "edge" } })).rejects.toBeInstanceOf(CloudflarePreDispatchRequestError);
    }
    expect(neverFetch).not.toHaveBeenCalled();

    // 3. Non-array collection results and missing Worker lookup ID reject; omitted legacy version items succeeds
    stubFetchResp(() => Response.json({ success: true, result: {}, errors: [], messages: [] }));
    await expect(client.get("/accounts")).rejects.toBeInstanceOf(CloudflareUpstreamError);
    await expect(client.get("/accounts/{account_id}/workers/scripts/{script_name}/deployments", scriptPath)).rejects.toBeInstanceOf(CloudflareUpstreamError);
    await expect(orNullOnNotFound(() => client.get("/accounts/{account_id}/workers/workers/{worker_id}", { path: { account_id: acct, worker_id: "edge-1" } }))).rejects.toBeInstanceOf(CloudflareUpstreamError);
    expect((await client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions", scriptPath)).data.result.items).toBeUndefined();
    stubFetchResp(() => Response.json({ success: true, result: { items: "bad" }, errors: [], messages: [] }));
    await expect(client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions", scriptPath)).rejects.toBeInstanceOf(CloudflareUpstreamError);
    // 4. Invalid UTF-8 bytes in 2xx JSON reject with CloudflareResponseBodyReadError, and GET /subdomain validates both booleans
    const enc = new TextEncoder();
    const badUtf8 = new Uint8Array([...enc.encode('{"success":true,"errors":[],"messages":[],"result":{"id":"edge-1","name":"'), 0x80, ...enc.encode('"}}')]);
    stubFetchResp(() => new Response(badUtf8, { status: 200, headers: { "content-type": "application/json" } }));
    await expect(client.get("/accounts/{account_id}/workers/workers/{worker_id}", { path: { account_id: acct, worker_id: "edge-1" } })).rejects.toBeInstanceOf(CloudflareResponseBodyReadError);
    stubFetchResp(() => Response.json({ success: true, errors: [], messages: [], result: { enabled: false } }));
    await expect(client.get("/accounts/{account_id}/workers/scripts/{script_name}/subdomain", scriptPath)).rejects.toBeInstanceOf(CloudflareUpstreamError);

    // 4. Write-mode client does not auto-retry 401/10000 behind caller's back
    const writeFetch = vi.fn(async () => cfErrResp(401, [{ code: 10000, message: "Auth error" }]));
    vi.stubGlobal("fetch", writeFetch);
    const writeTokens: Array<{ forceRefresh?: boolean } | undefined> = [];
    const writeClient = createCloudflareClient(async (opts) => { writeTokens.push(opts); return "tok"; }, undefined, { mode: "write" });
    await expect(writeClient.post("/accounts/{account_id}/workers/workers", { path: { account_id: acct }, body: { name: "edge" } })).rejects.toBeInstanceOf(CloudflareUpstreamError);
    expect(writeFetch).toHaveBeenCalledTimes(1);
    expect(writeTokens).toEqual([{ forceRefresh: false }]);

    // 5. Optional result on GET /user and GET /accounts/{account_id} succeeds when omitted or valid object with id, fails on null or invalid shape
    stubFetchResp(() => Response.json({ success: true, errors: [], messages: [] }));
    expect((await client.get("/user")).data.result).toBeUndefined();
    expect((await client.get("/accounts/{account_id}", { path: { account_id: acct } })).data.result).toBeUndefined();
    stubFetchResp(() => Response.json({ success: true, result: { id: "user-123" }, errors: [], messages: [] }));
    expect((await client.get("/user")).data.result).toEqual({ id: "user-123" });
    stubFetchResp(() => Response.json({ success: true, result: { id: acct, name: "Acme" }, errors: [], messages: [] }));
    expect((await client.get("/accounts/{account_id}", { path: { account_id: acct } })).data.result).toEqual({ id: acct, name: "Acme" });
    for (const invalidResult of [null, "wrong", {}, { id: "" }]) {
      stubFetchResp(() => Response.json({ success: true, result: invalidResult, errors: [], messages: [] }));
      await expect(client.get("/user")).rejects.toBeInstanceOf(CloudflareUpstreamError);
      await expect(client.get("/accounts/{account_id}", { path: { account_id: acct } })).rejects.toBeInstanceOf(CloudflareUpstreamError);
    }

    // 5b. Unusable 2xx mutation response returns verify_state while explicit success:false envelope stays check_input
    stubFetchResp(() => Response.json({ success: true, result: {}, errors: [], messages: [] }));
    const malformedWriteErr = await writeClient
      .post("/accounts/{account_id}/workers/workers/{worker_id}/versions", {
        path: { account_id: acct, worker_id: "w-1" },
        body: { main_module: "index.js" },
      })
      .catch((e: unknown) => e);
    expect(malformedWriteErr).toBeInstanceOf(CloudflareUpstreamError);
    expect((malformedWriteErr as CloudflareUpstreamError).classification.action).toBe("verify_state");
    expect((malformedWriteErr as CloudflareUpstreamError).classification.retryable).toBe(false);
    expect((malformedWriteErr as CloudflareUpstreamError).classification.observerIndeterminate).toBe(true);
    expect((malformedWriteErr as CloudflareUpstreamError).explicitEnvelopeFailure).toBe(false);

    stubFetchResp(() => Response.json({ success: false, errors: [{ code: 99999, message: "Rejected" }], messages: [] }));
    const explicitRejectionWriteErr = await writeClient
      .post("/accounts/{account_id}/workers/workers/{worker_id}/versions", {
        path: { account_id: acct, worker_id: "w-1" },
        body: { main_module: "index.js" },
      })
      .catch((e: unknown) => e);
    expect(explicitRejectionWriteErr).toBeInstanceOf(CloudflareUpstreamError);
    expect((explicitRejectionWriteErr as CloudflareUpstreamError).classification.action).toBe("check_input");
    expect((explicitRejectionWriteErr as CloudflareUpstreamError).explicitEnvelopeFailure).toBe(true);


    // 6. suppressNotFoundWarn only suppresses confirmed exact-code 404, not indeterminate proxy 404
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetchResp(() => new Response("Not Found", { status: 404 }));
    await expect(suppressed.get("/accounts/{account_id}", { path: { account_id: acct } })).rejects.toBeInstanceOf(CloudflareUpstreamError);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockClear();
    stubFetchResp(() => cfErrResp(404, [{ code: 10007, message: "Not found" }]));
    await expect(suppressed.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", scriptPath)).rejects.toBeInstanceOf(CloudflareUpstreamError);
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();

    // 7. Non-404 status with code 10007 is not treated as confirmed 404, and token-provider cause is stripped
    stubFetchResp(() => cfErrResp(400, [{ code: 10007, message: "Bad req" }]));
    await expect(orNullOnNotFound(() => client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", scriptPath))).rejects.toBeInstanceOf(CloudflareUpstreamError);
    const failingAuthClient = createCloudflareClient(async () => {
      throw Object.assign(new Error("oauth_failed"), { description: "sensitive-provider-diagnostic" });
    });
    const authErr = await failingAuthClient.get("/accounts").catch((e: unknown) => e);
    expect(authErr).toBeInstanceOf(CloudflareAuthUnavailableError);
    expect((authErr as Error).cause).toBeUndefined();
  });

  it("gives slice missing_permission rules precedence over customPlatformVerdict on 404/403", () => {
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
    expect(classified.kind).toBe("missing_permission");
    expect(classified.matchedCode).toBe(10023);
  });

  it("classifies unreadable/malformed 2xx mutation responses as verify_state while keeping explicit rejection envelopes as check_input", () => {
    const ambiguousWrite = classifyUpstreamHttpError({
      providerName: "Cloudflare",
      status: 200,
      mayHaveMutated: true,
      explicitEnvelopeFailure: false,
      body: { success: true, result: {} },
    });
    expect(ambiguousWrite.kind).toBe("unknown");
    expect(ambiguousWrite.action).toBe("verify_state");
    expect(ambiguousWrite.retryable).toBe(false);
    expect(ambiguousWrite.observerIndeterminate).toBe(true);

    const explicitRejection = classifyUpstreamHttpError({
      providerName: "Cloudflare",
      status: 200,
      mayHaveMutated: true,
      explicitEnvelopeFailure: true,
      body: { success: false, errors: [] },
    });
    expect(explicitRejection.action).toBe("check_input");

    const ambiguousRead = classifyUpstreamHttpError({
      providerName: "Cloudflare",
      status: 200,
      mayHaveMutated: false,
      explicitEnvelopeFailure: false,
      body: { success: true, result: "wrong" },
    });
    expect(ambiguousRead.action).toBe("check_input");
  });

  it("sanitizes fetch transport failures with CloudflareTransportError and preserves mayHaveMutated semantics", async () => {
    const rawFetchError = Object.assign(
      new Error("fetch failed for https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/workers/workers with Bearer tok-secret-999"),
      { name: "TimeoutError" },
    );
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(rawFetchError)));

    const readClient = createCloudflareClient("tok-secret-999");
    const readErr = await readClient
      .get("/accounts/{account_id}/workers/workers", { path: { account_id: TEST_ACCT } })
      .catch((e: unknown) => e);
    expect(readErr).toBeInstanceOf(CloudflareTransportError);
    expect((readErr as CloudflareTransportError).failureKind).toBe("timeout");
    expect((readErr as CloudflareTransportError).mayHaveMutated).toBe(false);
    expect((readErr as Error).message).not.toContain(TEST_ACCT);
    expect((readErr as Error).message).not.toContain("tok-secret-999");

    const writeClient = createCloudflareClient("tok-secret-999", undefined, { mode: "write" });
    const writeErr = await writeClient
      .post("/accounts/{account_id}/workers/workers", {
        path: { account_id: TEST_ACCT },
        body: { name: "edge-1" },
      })
      .catch((e: unknown) => e);
    expect(writeErr).toBeInstanceOf(CloudflareTransportError);
    expect((writeErr as CloudflareTransportError).failureKind).toBe("timeout");
    expect((writeErr as CloudflareTransportError).mayHaveMutated).toBe(true);
    expect((writeErr as Error).message).toContain("remote mutation outcome is unknown");
    expect((writeErr as Error).message).not.toContain(TEST_ACCT);
    expect((writeErr as Error).message).not.toContain("tok-secret-999");
  });

  it("reads a Worker that has no versions as empty instead of failing", async () => {
    const client = createCloudflareClient("tok", undefined, { suppressNotFoundWarn: true });
    const path = { account_id: TEST_ACCT, script_name: "edge" };
    stubFetchResp(() =>
      Response.json({ success: true, errors: null, messages: null, result: { items: [] } }),
    );
    const listed = await client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions", { path });
    expect(listed.data.result).toEqual({ items: [] });

    for (const code of [10071, 10222]) {
      stubFetchResp(() => cfErrResp(404, [{ code, message: "no version" }]));
      const missing = await orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}", {
          path: { ...path, version_id: "latest" },
        }),
      );
      expect(missing).toBeNull();
      // The same code on a route without a version proves nothing about that resource.
      await expect(
        orNullOnNotFound(() =>
          client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", { path }),
        ),
      ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    }
  });

  it("explains a rollback refused over changed secrets instead of advising a retry", async () => {
    stubFetchResp(() => cfErrResp(400, [{ code: 10220, message: "secrets have changed: API_KEY" }]));
    const err = await createCloudflareClient("tok", undefined, { mode: "write" })
      .post("/accounts/{account_id}/workers/scripts/{script_name}/deployments", {
        path: { account_id: TEST_ACCT, script_name: "edge" },
        body: { strategy: "percentage", versions: [] },
      })
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(CloudflareUpstreamError);
    expect(String(err)).toMatch(/secrets have changed since it was deployed[\s\S]*Do not retry/);
    expect(String(err)).not.toMatch(/API_KEY|retry with valid parameters/);
  });

  it("requires route-matching not-found codes for orNullOnNotFound and suppressNotFoundWarn", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const suppressed = createCloudflareClient("tok", undefined, { suppressNotFoundWarn: true });

    // Mismatched code 10056 (secret not found) on a Worker lookup route is NOT a confirmed Worker 404.
    stubFetchResp(() => cfErrResp(404, [{ code: 10056, message: "Secret not found" }]));
    await expect(
      orNullOnNotFound(() =>
        suppressed.get("/accounts/{account_id}/workers/workers/{worker_id}", {
          path: { account_id: TEST_ACCT, worker_id: "edge-1" },
        }),
      ),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    expect(warnSpy).toHaveBeenCalled();

    // Matching code 10007 on the same Worker lookup route IS a confirmed Worker 404.
    warnSpy.mockClear();
    stubFetchResp(() => cfErrResp(404, [{ code: 10007, message: "Worker not found" }]));
    const missing = await orNullOnNotFound(() =>
      suppressed.get("/accounts/{account_id}/workers/workers/{worker_id}", {
        path: { account_id: TEST_ACCT, worker_id: "edge-1" },
      }),
    );
    expect(missing).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("validates present putSecret result metadata while still permitting omitted result", async () => {
    const writeClient = createCloudflareClient("tok", undefined, { mode: "write" });
    const req = {
      path: { account_id: TEST_ACCT, script_name: "edge-1" },
      body: { name: "API_KEY", text: "super-secret", type: "secret_text" as const },
    };

    stubFetchResp(() => Response.json({ success: true, result: {}, errors: [], messages: [] }));
    await expect(
      writeClient.put("/accounts/{account_id}/workers/scripts/{script_name}/secrets", req),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);

    stubFetchResp(() => Response.json({ success: true, errors: [], messages: [] }));
    const omitted = await writeClient.put(
      "/accounts/{account_id}/workers/scripts/{script_name}/secrets",
      req,
    );
    expect(omitted.data.result).toBeUndefined();

    stubFetchResp(() =>
      Response.json({
        success: true,
        result: { name: "API_KEY", type: "secret_text" },
        errors: [],
        messages: [],
      }),
    );
    const present = await writeClient.put(
      "/accounts/{account_id}/workers/scripts/{script_name}/secrets",
      req,
    );
    expect(present.data.result).toEqual({ name: "API_KEY", type: "secret_text" });
  });
  it("treats both HTTP 403 and HTTP 401 code 10023 as terminal confirmed permission refusals without refreshing or replaying", async () => {
    const deleteSpec =
      CF_OPERATIONS["DELETE /accounts/{account_id}/workers/workers/{worker_id}"]?.executionOutcome;
    if (!deleteSpec) throw new Error("Expected deleteWorker executionOutcome");

    const tokenCalls403: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
    const fetch403 = vi.fn(async () =>
      new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 10023, message: "Forbidden: Missing Workers Scripts Write" }],
          result: null,
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetch403);
    const client403 = createCloudflareClient(
      async (opts) => {
        tokenCalls403.push(opts);
        return opts?.forceRefresh ? "fresh-token" : "initial-token";
      },
      { slice: CF_SLICES["worker-script"], boundValues: { account_id: TEST_ACCT, script_name: "edge" } },
      { mode: "write" },
    );
    let caught403: unknown;
    try {
      await runCloudflareMutation(
        () =>
          client403.delete("/accounts/{account_id}/workers/workers/{worker_id}", {
            path: { account_id: TEST_ACCT, worker_id: "11111111-2222-3333-4444-555555555555" },
          }),
        { outcomeSpec: deleteSpec },
      );
    } catch (err) {
      caught403 = err;
    }
    expect(caught403).toBeInstanceOf(ActionApplyError);
    expect(fetch403).toHaveBeenCalledTimes(1);
    expect(tokenCalls403).toEqual([{ forceRefresh: false }]);

    const tokenCalls401: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
    const fetch401 = vi.fn(async () =>
      new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 10023, message: "Authentication error" }],
          result: null,
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetch401);
    const client401 = createCloudflareClient(
      async (opts) => {
        tokenCalls401.push(opts);
        return opts?.forceRefresh ? "fresh-token" : "initial-token";
      },
      { slice: CF_SLICES["worker-script"], boundValues: { account_id: TEST_ACCT, script_name: "edge" } },
      { mode: "write" },
    );
    let caught401: unknown;
    try {
      await runCloudflareMutation(
        () =>
          client401.delete("/accounts/{account_id}/workers/workers/{worker_id}", {
            path: { account_id: TEST_ACCT, worker_id: "11111111-2222-3333-4444-555555555555" },
          }),
        { outcomeSpec: deleteSpec },
      );
    } catch (err) {
      caught401 = err;
    }
    expect(caught401).toBeInstanceOf(ActionApplyError);
    expect(fetch401).toHaveBeenCalledTimes(1);
    expect(tokenCalls401).toEqual([{ forceRefresh: false }]);
  });

  it("classifies pre-dispatch path/scope/mode validation failures as deterministic ActionApplyError rather than ActionOutcomeUnknownError", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("socket hang up");
    });
    vi.stubGlobal("fetch", fetchMock);
    const writeClient = createCloudflareClient("test-token", undefined, { mode: "write" });
    const scopedWriteClient = scopeTo(writeClient, {
      "/accounts/{account_id}": { account_id: TEST_ACCT },
    });
    const deleteSecretSpec =
      CF_OPERATIONS[
        "DELETE /accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}"
      ]?.executionOutcome;
    if (!deleteSecretSpec) throw new Error("Expected deleteSecret executionOutcome");

    for (const badSecretName of ["", ".", ".."]) {
      let caught: unknown;
      try {
        await runCloudflareMutation(
          () =>
            scopedWriteClient.delete(
              "/accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
              {
                path: {
                  script_name: "my-worker",
                  secret_name: badSecretName,
                },
              },
            ),
          { outcomeSpec: deleteSecretSpec },
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ActionApplyError);
      expect(caught).not.toBeInstanceOf(ActionOutcomeUnknownError);
    }

    await expect(
      runCloudflareMutation(
        () =>
          (
            scopedWriteClient.delete as (
              path: string,
              init?: Record<string, unknown>,
            ) => Promise<unknown>
          )("/user"),
        { outcomeSpec: deleteSecretSpec },
      ),
    ).rejects.toBeInstanceOf(ActionApplyError);

    await expect(
      runCloudflareMutation(
        () =>
          (
            scopedWriteClient.delete as (
              path: string,
              init?: Record<string, unknown>,
            ) => Promise<unknown>
          )("/accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}", {
            path: {
              account_id: "ffffffffffffffffffffffffffffffff",
              script_name: "my-worker",
              secret_name: "API_KEY",
            },
          }),
        { outcomeSpec: deleteSecretSpec },
      ),
    ).rejects.toBeInstanceOf(ActionApplyError);

    const readClient = createCloudflareClient("test-token");
    await expect(
      runCloudflareMutation(
        () =>
          readClient.delete(
            "/accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
            {
              path: {
                account_id: TEST_ACCT,
                script_name: "my-worker",
                secret_name: "API_KEY",
              },
            },
          ),
        { outcomeSpec: deleteSecretSpec },
      ),
    ).rejects.toBeInstanceOf(ActionApplyError);
    expect(fetchMock).not.toHaveBeenCalled();

    await expect(
      runCloudflareMutation(
        () =>
          writeClient.delete(
            "/accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
            {
              path: {
                account_id: TEST_ACCT,
                script_name: "my-worker",
                secret_name: "API_KEY",
              },
            },
          ),
        { outcomeSpec: deleteSecretSpec },
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects empty 202 responses on bodyless DELETE routes instead of treating them as confirmed deletion", async () => {
    const writeClient = createCloudflareClient("test-token", undefined, { mode: "write" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 202 })));
    await expect(
      writeClient.delete("/accounts/{account_id}/workers/scripts/{script_name}", {
        path: { account_id: TEST_ACCT, script_name: "edge" },
      }),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);

    for (const okStatus of [200, 204]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: okStatus })));
      const res = await writeClient.delete("/accounts/{account_id}/workers/scripts/{script_name}", {
        path: { account_id: TEST_ACCT, script_name: "edge" },
      });
      expect(res.data.success).toBe(true);
    }
  });

  it("honors the matched operation's compiled executionOutcome.timeoutMs for typed client requests", async () => {
    const observedTimeouts: number[] = [];
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      observedTimeouts.push(ms);
      return new AbortController().signal;
    });
    try {
      const writeClient = createCloudflareClient("test-token", undefined, { mode: "write" });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({
            success: true,
            errors: [],
            messages: [],
            result: { id: "11111111-2222-4333-8444-555555555555" },
          }),
        ),
      );
      await writeClient.post("/accounts/{account_id}/workers/workers/{worker_id}/versions", {
        path: { account_id: TEST_ACCT, worker_id: "11111111-2222-4333-8444-555555555555" },
        body: { main_module: "index.js", modules: [] },
      });
      expect(observedTimeouts.at(-1)).toBe(60_000);

      const customClient = createCloudflareClient("test-token", undefined, {
        mode: "write",
        timeoutMs: 12_345,
      });
      await customClient.post("/accounts/{account_id}/workers/workers/{worker_id}/versions", {
        path: { account_id: TEST_ACCT, worker_id: "11111111-2222-4333-8444-555555555555" },
        body: { main_module: "index.js", modules: [] },
      });
      expect(observedTimeouts.at(-1)).toBe(12_345);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("applies compiled responseProjection.omitFields at the JSON boundary and strips Content-Length", async () => {
    const client = createCloudflareClient("test-token");
    const rawSettings = JSON.stringify({
      success: true,
      errors: [],
      messages: [],
      result: {
        compatibility_date: "2026-01-15",
        bindings: [
          { name: "KV_STORE", type: "kv_namespace", namespace_id: "kv-1" },
          { name: "STRIPE_KEY", type: "secret_text", text: "sk_live_secret_value" },
          { name: "JWT_KEY", type: "secret_key", key_base64: "AAAA", key_jwk: { k: "secret" } },
        ],
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(rawSettings, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-length": String(rawSettings.length),
          },
        }),
      ),
    );
    const settingsRes = await client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
      path: { account_id: "0123456789abcdef0123456789abcdef", script_name: "edge" },
    });
    expect(settingsRes.headers.get("content-length")).toBeNull();
    const serializedSettings = JSON.stringify(settingsRes.data);
    expect(serializedSettings).not.toContain("sk_live_secret_value");
    expect(serializedSettings).not.toContain("key_base64");
    expect(serializedSettings).not.toContain("key_jwk");
    expect(settingsRes.data.result?.bindings).toEqual([
      { name: "KV_STORE", type: "kv_namespace", namespace_id: "kv-1" },
      { name: "STRIPE_KEY", type: "secret_text" },
      { name: "JWT_KEY", type: "secret_key" },
    ]);

    // Also verifies listWorkers strips result[].previews_base_config.env while handling missing intermediate paths.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          success: true,
          errors: [],
          messages: [],
          result: [
            {
              id: "w-1",
              name: "worker-with-env",
              previews_base_config: {
                env: { SECRET: { type: "secret_text", text: "sk_live_preview" } },
                compatibility_date: "2026-01-15",
              },
            },
            { id: "w-2", name: "worker-without-previews" },
          ],
        }),
      ),
    );
    const listRes = await client.get("/accounts/{account_id}/workers/workers", {
      path: { account_id: "0123456789abcdef0123456789abcdef" },
    });
    const serializedList = JSON.stringify(listRes.data);
    expect(serializedList).not.toContain("sk_live_preview");
    expect(listRes.data.result).toEqual([
      {
        id: "w-1",
        name: "worker-with-env",
        previews_base_config: { compatibility_date: "2026-01-15" },
      },
      { id: "w-2", name: "worker-without-previews" },
    ]);
  });

});

