import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchRequestError,
  CloudflareResponseBodyReadError,
  createCloudflareClient,
  isEligibleFor401ErrorRefresh,
  isEligibleFor401TokenRefresh,
  orNullOnNotFound,
  scopeTo,
  type Api,
  type OperationOf,
} from "../src/cloudflare-client.js";
import { CloudflareUpstreamError } from "../src/metadata/remediation.js";
import { CF_SLICES } from "../src/metadata/generated/cf-catalog.js";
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
    const cases: Array<{
      readonly label: string;
      readonly makeResponse: () => Response;
      readonly expectedKind: string;
    }> = [
      {
        label: "rate-limit 971",
        makeResponse: () =>
          Response.json(
            { success: false, errors: [{ code: 971, message: "Rate limit exceeded" }] },
            { status: 401 },
          ),
        expectedKind: "rate_limited",
      },
      {
        label: "nested rate-limit 971 under 10000",
        makeResponse: () =>
          Response.json(
            {
              success: false,
              errors: [
                {
                  code: 10000,
                  message: "Authentication error",
                  error_chain: [{ code: 971, message: "Rate limit exceeded" }],
                },
              ],
            },
            { status: 401 },
          ),
        expectedKind: "rate_limited",
      },
      {
        label: "routing failure 7000",
        makeResponse: () =>
          Response.json(
            { success: false, errors: [{ code: 7000, message: "No route for that URI" }] },
            { status: 401 },
          ),
        expectedKind: "unknown",
      },
      {
        label: "routing failure 7003",
        makeResponse: () =>
          Response.json(
            { success: false, errors: [{ code: 7003, message: "Could not route" }] },
            { status: 401 },
          ),
        expectedKind: "unknown",
      },
      {
        label: "non-JSON WAF HTML 401",
        makeResponse: () => new Response("<html>WAF 401</html>", { status: 401 }),
        expectedKind: "authentication_failed",
      },
        {
          label: "unrelated proxy JSON 401",
          makeResponse: () => Response.json({ error: "proxy auth required" }, { status: 401 }),
          expectedKind: "authentication_failed",
        },
        {
          label: "unknown numeric code 401 (no credential-rejection evidence)",
          makeResponse: () =>
            Response.json(
              { success: false, errors: [{ code: 99999, message: "Unclassified error" }] },
              { status: 401 },
            ),
          expectedKind: "authentication_failed",
        },
        {
          label: "exact-code permission refusal 9109 on 401",
          makeResponse: () =>
            Response.json(
              { success: false, errors: [{ code: 9109, message: "Unauthorized" }] },
              { status: 401 },
            ),
          expectedKind: "missing_permission",
        },
      ];

    for (const tc of cases) {
      const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
      const fetchMock = vi.fn(async () => tc.makeResponse());
      vi.stubGlobal("fetch", fetchMock);

      const client = createCloudflareClient(async (opts) => {
        tokenCalls.push(opts);
        return opts?.forceRefresh ? "refreshed-token" : "initial-token";
      });

      let caught: unknown;
      try {
        await client.get("/accounts", { query: { page: 1, per_page: 50 } });
      } catch (err) {
        caught = err;
      }
      expect(caught, tc.label).toBeInstanceOf(CloudflareUpstreamError);
      expect((caught as CloudflareUpstreamError).classification.kind, tc.label).toBe(
        tc.expectedKind,
      );
      expect(tokenCalls, tc.label).toEqual([{ forceRefresh: false }]);
      expect(fetchMock, tc.label).toHaveBeenCalledTimes(1);
    }
  });

  it("does not turn HTTP 404 routing failures 7000/7003 into null in orNullOnNotFound (1397-P11-2)", async () => {
    const client = createCloudflareClient("tok");
    for (const routingCode of [7000, 7003]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json(
            { success: false, errors: [{ code: routingCode, message: "No route for the URI" }] },
            { status: 404 },
          ),
        ),
      );
      await expect(
        orNullOnNotFound(() =>
          client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
            path: {
              account_id: "0123456789abcdef0123456789abcdef",
              script_name: "edge",
            },
          }),
        ),
      ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    }

    // Definitive 404/10007 still returns null
    // Unrecognized numeric code on HTTP 404 is status-fallback/indeterminate and must NOT return null
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { success: false, errors: [{ code: 99999, message: "Proxy not found" }] },
          { status: 404 },
        ),
      ),
    );
    await expect(
      orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/workers/{worker_id}", {
          path: {
            account_id: "0123456789abcdef0123456789abcdef",
            worker_id: "11111111-2222-3333-4444-555555555555",
          },
        }),
      ),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { success: false, errors: [{ code: 10007, message: "Script not found" }] },
          { status: 404 },
        ),
      ),
    );
    expect(
      await orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
          path: {
            account_id: "0123456789abcdef0123456789abcdef",
            script_name: "edge",
          },
        }),
      ),
    ).toBeNull();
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
    const client = createCloudflareClient("tok");

    // 1. 404 carrying both 10007 and routing code 7003 stays indeterminate (not null)
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { success: false, errors: [{ code: 10007, message: "Not found" }, { code: 7003, message: "No route" }] },
          { status: 404 },
        ),
      ),
    );
    await expect(
      orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
          path: { account_id: acct, script_name: "edge" },
        }),
      ),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);

    // 2. Invalid maxResponseBytes fails pre-dispatch without calling fetch
    const neverFetch = vi.fn();
    vi.stubGlobal("fetch", neverFetch);
    for (const badLimit of [0, -1, 1.5, Number.NaN]) {
      const badClient = createCloudflareClient("tok", undefined, { mode: "write", maxResponseBytes: badLimit });
      await expect(
        badClient.post("/accounts/{account_id}/workers/workers", { path: { account_id: acct }, body: { name: "edge" } }),
      ).rejects.toBeInstanceOf(CloudflarePreDispatchRequestError);
    }
    expect(neverFetch).not.toHaveBeenCalled();

    // 3. Non-array result on collection GET /accounts is rejected
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ success: true, result: {}, errors: [], messages: [] })),
    );
    await expect(client.get("/accounts")).rejects.toBeInstanceOf(CloudflareUpstreamError);

    // 4. Write-mode client does not auto-retry 401/10000 behind caller's back
    const writeFetch = vi.fn(async () =>
      Response.json({ success: false, errors: [{ code: 10000, message: "Auth error" }] }, { status: 401 }),
    );
    vi.stubGlobal("fetch", writeFetch);
    const writeTokens: Array<{ forceRefresh?: boolean } | undefined> = [];
    const writeClient = createCloudflareClient(
      async (opts) => {
        writeTokens.push(opts);
        return "tok";
      },
      undefined,
      { mode: "write" },
    );
    await expect(
      writeClient.post("/accounts/{account_id}/workers/workers", { path: { account_id: acct }, body: { name: "edge" } }),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    expect(writeFetch).toHaveBeenCalledTimes(1);
    expect(writeTokens).toEqual([{ forceRefresh: false }]);

    // 5. Optional result on GET /user and GET /accounts/{account_id} succeeds when omitted, fails on null
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, errors: [], messages: [] })));
    expect((await client.get("/user")).data.result).toBeUndefined();
    expect((await client.get("/accounts/{account_id}", { path: { account_id: acct } })).data.result).toBeUndefined();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, result: null, errors: [], messages: [] })));
    await expect(client.get("/user")).rejects.toBeInstanceOf(CloudflareUpstreamError);

    // 6. suppressNotFoundWarn only suppresses confirmed exact-code 404, not indeterminate proxy 404
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const suppressed = createCloudflareClient("tok", undefined, { suppressNotFoundWarn: true });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Not Found", { status: 404 })));
    await expect(suppressed.get("/accounts/{account_id}", { path: { account_id: acct } })).rejects.toBeInstanceOf(
      CloudflareUpstreamError,
    );
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockClear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ success: false, errors: [{ code: 10007, message: "Not found" }] }, { status: 404 })),
    );
    await expect(
      suppressed.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", {
        path: { account_id: acct, script_name: "edge" },
      }),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();

    // 7. Non-404 status with code 10007 is not treated as confirmed 404, and token-provider cause is stripped
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ success: false, errors: [{ code: 10007, message: "Bad req" }] }, { status: 400 })),
    );
    await expect(
      orNullOnNotFound(() => client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings", { path: { account_id: acct, script_name: "edge" } })),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    const failingAuthClient = createCloudflareClient(async () => {
      throw Object.assign(new Error("oauth_failed"), { description: "sensitive-provider-diagnostic" });
    });
    const authErr = await failingAuthClient.get("/accounts").catch((e: unknown) => e);
    expect(authErr).toBeInstanceOf(CloudflareAuthUnavailableError);
    expect((authErr as Error).cause).toBeUndefined();
  });

});

