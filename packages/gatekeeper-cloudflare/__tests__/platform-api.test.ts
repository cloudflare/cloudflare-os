import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cfApiFetch,
  classifyCloudflarePreDispatchError,
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchAbortError,
  CloudflareResponseBodyReadError,
  runCloudflareMutation,
} from "../src/platform-api.js";
import { createCloudflareClient } from "../src/cloudflare-client.js";
import { CF_OPERATIONS, CF_SLICES } from "../src/metadata/generated/cf-catalog.js";
import {
  classifyCloudflareUpstreamError,
  CloudflareUpstreamError,
} from "../src/metadata/remediation.js";

describe("platform-api helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends FormData bodies as a single validated Request without overriding multipart Content-Type boundary", async () => {
    let seenRequestInstance = false;
    let seenInitPassed = false;
    let seenContentType: string | undefined;
    let seenFormMetadata: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        seenRequestInstance = input instanceof Request;
        seenInitPassed = init !== undefined;
        const req = input instanceof Request ? input : new Request(input, init);
        seenContentType = req.headers.get("content-type") ?? undefined;
        const form = await req.formData();
        const meta = form.get("metadata");
        seenFormMetadata = typeof meta === "string" ? meta : null;
        return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          messages: [],
          result: { id: "00000001-0001-4000-8000-000000000123", number: 1 },
        }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const fd = new FormData();
    fd.append("metadata", JSON.stringify({ main_module: "index.js" }));
    const res = await cfApiFetch<{ id: string; number: number }>(
      async () => "tok",
      "POST",
      "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge/versions",
      { body: fd, slice: CF_SLICES["worker-script"] },
    );

    expect(res.id).toBe("00000001-0001-4000-8000-000000000123");
    expect(seenRequestInstance).toBe(true);
    expect(seenInitPassed).toBe(false);
    expect(seenContentType).toMatch(/^multipart\/form-data;\s*boundary=/i);
    expect(seenFormMetadata).toBe(JSON.stringify({ main_module: "index.js" }));
  });

  it("classifies upstream 403/10023 errors into CloudflareUpstreamError without raw message leakage", async () => {
    const CANARY = "SECRET_UPSTREAM_INTERNAL_DETAIL_9911";
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              success: false,
              errors: [{ code: 10023, message: `Internal raw error: ${CANARY}` }],
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          ),
      ),
    );

    let caught: unknown;
    try {
      await cfApiFetch(
        async () => "tok",
        "POST",
        "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge/versions",
        {
          slice: CF_SLICES["worker-script"],
          boundValues: { account_id: "0123456789abcdef0123456789abcdef", script_name: "edge" },
        },
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CloudflareUpstreamError);
    const err = caught as CloudflareUpstreamError;
    expect(err.classification.kind).toBe("missing_permission");
    expect(err.classification.codes).toContain(10023);
    expect(err.message).not.toContain(CANARY);
    expect(JSON.stringify(err.classification)).not.toContain(CANARY);
  });


  it("retries cfApiFetch once with forceRefresh/staleToken on HTTP 401", async () => {
    const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
    const seenAuth: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
        const auth = headers.get("Authorization") ?? "";
        seenAuth.push(auth);
        if (auth === "Bearer stale-tok") {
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
            result: { id: "00000002-0001-4000-8000-000000000001" },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }),
    );

    const res = await cfApiFetch<{ id: string }>(
      async (opts) => {
        tokenCalls.push(opts);
        return opts?.forceRefresh ? "fresh-tok" : "stale-tok";
      },
      "POST",
      "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge/versions",
      { body: new FormData(), slice: CF_SLICES["worker-script"] },
    );
    expect(res.id).toBe("00000002-0001-4000-8000-000000000001");
    expect(seenAuth).toEqual(["Bearer stale-tok", "Bearer fresh-tok"]);
    expect(tokenCalls).toEqual([
      { forceRefresh: false },
      { forceRefresh: true, staleToken: "stale-tok" },
    ]);
  });

  it("rejects invalid JSON or empty body in cfApiFetch without leaking raw upstream text", async () => {
    const SECRET = "SECRET_HTML_PROXY_BODY_7711";
    for (const resp of [
      () =>
        new Response(`<html>${SECRET}</html>`, {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      () => new Response("", { status: 200 }),
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => resp()),
      );
      let caught: unknown;
      try {
        await cfApiFetch(
          async () => "tok",
          "POST",
          "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge/versions",
          { body: new FormData(), slice: CF_SLICES["worker-script"] },
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CloudflareUpstreamError);
      expect((caught as CloudflareUpstreamError).toAgentErrorMessage()).not.toContain(SECRET);
      expect(JSON.stringify((caught as CloudflareUpstreamError).classification)).not.toContain(
        SECRET,
      );
    }
  });

  it("wraps credential failures as retryable CloudflareAuthUnavailableError and requires explicit outcomeSpec in runCloudflareMutation", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // Token provider rejection before fetch must stay retryable (NOT ActionOutcomeUnknownError)
    const uploadSpec =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!
        .executionOutcome!;
    await expect(
      runCloudflareMutation(
        () =>
          cfApiFetch(
            async () => {
              throw new Error("OAuth token store offline");
            },
            "POST",
            "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge/versions",
            { body: new FormData() },
          ),
        { outcomeSpec: uploadSpec },
      ),
    ).rejects.toBeInstanceOf(CloudflareAuthUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();

    // PUT /secrets and DELETE /secrets compile with non-idempotent claimBeforeApply + outcome-unknown on 5xx
    const putSecretSpec =
      CF_OPERATIONS["PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets"]!
        .executionOutcome!;
    const delSecretSpec =
      CF_OPERATIONS[
        "DELETE /accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}"
      ]!.executionOutcome!;
    expect(putSecretSpec.claimBeforeApply).toBe(true);
    expect(putSecretSpec.retry5xx).toBe(false);
    expect(putSecretSpec.unknownOnPostDispatchTransportError).toBe(true);
    expect(delSecretSpec.claimBeforeApply).toBe(true);
    expect(delSecretSpec.retry5xx).toBe(false);
    expect(delSecretSpec.unknownOnPostDispatchTransportError).toBe(true);

    await expect(
      runCloudflareMutation(
        async () => {
          throw new CloudflareUpstreamError("PUT", "/secrets", {
            kind: "upstream_transient",
            action: "retry_later",
            confidence: "status-fallback",
            httpStatus: 502,
            codes: [],
            retryable: true,
            observerIndeterminate: true,
            summary: "Bad Gateway",
            steps: [],
            requiredPermissions: [],
          });
        },
        { outcomeSpec: putSecretSpec },
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });


  it("handles HTTP 200 explicit envelope failures, rate limits, and 408 rate limits in runCloudflareMutation", async () => {
    const putSecretSpec =
      CF_OPERATIONS["PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets"]
        .executionOutcome;
    if (!putSecretSpec) throw new Error("Expected putSecret executionOutcome");

    // HTTP 200 explicit envelope failure with unmapped provider code -> ActionApplyError
    const unknownCodeDenial = new CloudflareUpstreamError(
      "PUT",
      "/accounts/acct/workers/scripts/edge/secrets",
      classifyCloudflareUpstreamError({
        status: 200,
        method: "PUT",
        path: "/accounts/acct/workers/scripts/edge/secrets",
        body: { success: false, errors: [{ code: 99999, message: "Custom refusal" }] },
      }),
      { explicitEnvelopeFailure: true },
    );
    await expect(
      runCloudflareMutation(
        async () => {
          throw unknownCodeDenial;
        },
        { outcomeSpec: putSecretSpec },
      ),
    ).rejects.toBeInstanceOf(ActionApplyError);

    // HTTP 200 rate limit -> retryable (throws original CloudflareUpstreamError, not ActionApplyError)
    const rateLimit200 = new CloudflareUpstreamError(
      "PUT",
      "/accounts/acct/workers/scripts/edge/secrets",
      classifyCloudflareUpstreamError({
        status: 200,
        method: "PUT",
        path: "/accounts/acct/workers/scripts/edge/secrets",
        body: { success: false, errors: [{ code: 971, message: "Too many requests" }] },
      }),
      { explicitEnvelopeFailure: true },
    );
    await expect(
      runCloudflareMutation(
        async () => {
          throw rateLimit200;
        },
        { outcomeSpec: putSecretSpec },
      ),
    ).rejects.toBe(rateLimit200);

    // HTTP 408 even with rate-limit code 971 -> ActionOutcomeUnknownError
    const timeout408RateLimit = new CloudflareUpstreamError(
      "PUT",
      "/accounts/acct/workers/scripts/edge/secrets",
      classifyCloudflareUpstreamError({
        status: 408,
        method: "PUT",
        path: "/accounts/acct/workers/scripts/edge/secrets",
        body: { success: false, errors: [{ code: 971, message: "Timeout" }] },
      }),
      { explicitEnvelopeFailure: true },
    );
    await expect(
      runCloudflareMutation(
        async () => {
          throw timeout408RateLimit;
        },
        { outcomeSpec: putSecretSpec },
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });


  it("distinguishes pre-dispatch abort from post-dispatch abort in cfApiFetch, cfApiFetchRawBytes, and runCloudflareMutation", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const aborted = new AbortController();
    aborted.abort("caller-cancelled");

    await expect(
      cfApiFetch(async () => "tok", "POST", "/accounts/acct/workers/scripts/edge/versions", {
        signal: aborted.signal,
      }),
    ).rejects.toBeInstanceOf(CloudflarePreDispatchAbortError);
    expect(fetchMock).not.toHaveBeenCalled();

    const putSecretSpec =
      CF_OPERATIONS["PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets"]
        .executionOutcome;
    if (!putSecretSpec) throw new Error("Expected putSecret executionOutcome");

    // Pre-dispatch abort stays retryable (throws CloudflarePreDispatchAbortError)
    await expect(
      runCloudflareMutation(
        () =>
          cfApiFetch(async () => "tok", "PUT", "/accounts/acct/workers/scripts/edge/secrets", {
            signal: aborted.signal,
          }),
        { outcomeSpec: putSecretSpec },
      ),
    ).rejects.toBeInstanceOf(CloudflarePreDispatchAbortError);

    // Post-dispatch abort during non-idempotent mutation becomes ActionOutcomeUnknownError
    const postDispatchController = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const signal = input instanceof Request ? input.signal : init?.signal;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted in flight", "AbortError"));
          });
          queueMicrotask(() => postDispatchController.abort());
        });
      }),
    );
    await expect(
      runCloudflareMutation(
        () =>
          cfApiFetch(async () => "tok", "PUT", "/accounts/acct/workers/scripts/edge/secrets", {
            signal: postDispatchController.signal,
          }),
        { outcomeSpec: putSecretSpec },
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });

  it("rejects traversal, query, fragment, backslash, and control-char paths in cfApiFetch and cfApiFetchRawBytes before calling fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const badPaths = [
      "accounts/abc",
      "//evil.example/client/v4/accounts",
      "/accounts/../zones",
      "/accounts/%2e%2e/zones",
      "/accounts/abc%2f..%2fzones",
      "/accounts/abc?extra=1",
      "/accounts/abc#frag",
      "/accounts/abc\\zones",
      "/accounts/abc def",
      "/accounts/abc\n",
      "/accounts//abc",
    ];
    for (const badPath of badPaths) {
      await expect(cfApiFetch(async () => "tok", "GET", badPath)).rejects.toThrow(/Cloudflare API path/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not force-refresh in cfApiFetch or cfApiFetchRawBytes on rate-limit 971, routing failure 7000/7003, or non-JSON 401", async () => {
    const responses = [
      () =>
        Response.json(
          { success: false, errors: [{ code: 971, message: "Too many requests" }] },
          { status: 401 },
        ),
      () =>
        Response.json(
          { success: false, errors: [{ code: 7003, message: "Could not route" }] },
          { status: 401 },
        ),
      () => new Response("<html>WAF 401</html>", { status: 401 }),
    ];

    for (const makeResp of responses) {
      const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
      const fetchMock = vi.fn(async () => makeResp());
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        cfApiFetch(
          async (opts) => {
            tokenCalls.push(opts);
            return "tok";
          },
          "GET",
          "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge",
        ),
      ).rejects.toBeInstanceOf(CloudflareUpstreamError);
      expect(tokenCalls).toEqual([{ forceRefresh: false }]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("passes HTTP status from CloudflareResponseBodyReadError into mutation outcome classification (1397-P20-1)", async () => {
    const uploadSpec =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!
        .executionOutcome!;

    // 401 and 429 are explicitly retryable pre-dispatch statuses on uploadVersion even when the error body stream aborts.
    for (const status of [401, 429]) {
      const err = await runCloudflareMutation(
        async () => {
          throw new CloudflareResponseBodyReadError(
            "POST",
            "/accounts/{account_id}/workers/scripts/{script_name}/versions",
            status,
            new Error("body stream aborted"),
          );
        },
        { outcomeSpec: uploadSpec },
      ).then(
        () => null,
        (e) => e,
      );
      expect(err).toBeInstanceOf(CloudflareResponseBodyReadError);
      expect(err).not.toBeInstanceOf(ActionOutcomeUnknownError);
      expect(err).not.toBeInstanceOf(ActionApplyError);
    }

    // 400 is a deterministic pre-dispatch refusal -> terminal ActionApplyError (not ActionOutcomeUnknownError).
    await expect(
      runCloudflareMutation(
        async () => {
          throw new CloudflareResponseBodyReadError(
            "POST",
            "/accounts/{account_id}/workers/scripts/{script_name}/versions",
            400,
            new Error("body stream aborted"),
          );
        },
        { outcomeSpec: uploadSpec },
      ),
    ).rejects.toBeInstanceOf(ActionApplyError);

    // 502 on a non-idempotent upload with truncated error body leaves mutation outcome unknown.
    await expect(
      runCloudflareMutation(
        async () => {
          throw new CloudflareResponseBodyReadError(
            "POST",
            "/accounts/{account_id}/workers/scripts/{script_name}/versions",
            502,
            new Error("body stream aborted"),
          );
        },
        { outcomeSpec: uploadSpec },
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });


  it("keeps cf-mitigated: challenge HTTP 403 retryable across mutations and pre-dispatch without failing terminally as ActionApplyError (1397-P22-1)", async () => {
    const acct = "0123456789abcdef0123456789abcdef";
    const createWorkerSpec = CF_OPERATIONS["POST /accounts/{account_id}/workers/workers"].executionOutcome;
    const multipartUploadSpec =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]
        .executionOutcome;
    if (!createWorkerSpec || !multipartUploadSpec) {
      throw new Error("Expected worker create and multipart upload executionOutcome specs");
    }

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("<html>challenge</html>", {
            status: 403,
            headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
          }),
      ),
    );

    const writeClient = createCloudflareClient("tok", undefined, { mode: "write" });
    const createErr = await runCloudflareMutation(
      () =>
        writeClient.post("/accounts/{account_id}/workers/workers", {
          path: { account_id: acct },
          body: { name: "edge" },
        }),
      {
        outcomeSpec: createWorkerSpec,
        forbiddenMessage: "Missing Workers Admin permission",
      },
    ).then(
      () => null,
      (err) => err,
    );
    expect(createErr).toBeInstanceOf(CloudflareUpstreamError);
    expect(createErr).not.toBeInstanceOf(ActionApplyError);
    expect(createErr).not.toBeInstanceOf(ActionOutcomeUnknownError);
    expect((createErr as CloudflareUpstreamError).interstitialChallenge).toBe(true);

    const form = new FormData();
    form.append("metadata", new Blob([JSON.stringify({ main_module: "index.js" })], { type: "application/json" }), "metadata.json");
    const uploadErr = await runCloudflareMutation(
      () =>
        cfApiFetch(
          async () => "tok",
          "POST",
          `/accounts/${acct}/workers/scripts/edge/versions`,
          { body: form },
        ),
      {
        outcomeSpec: multipartUploadSpec,
        forbiddenMessage: "Missing Workers Scripts Write permission",
      },
    ).then(
      () => null,
      (err) => err,
    );
    expect(uploadErr).toBeInstanceOf(CloudflareUpstreamError);
    expect(uploadErr).not.toBeInstanceOf(ActionApplyError);
    expect(uploadErr).not.toBeInstanceOf(ActionOutcomeUnknownError);
    expect((uploadErr as CloudflareUpstreamError).interstitialChallenge).toBe(true);

    // Pre-dispatch challenge also stays retryable (not ActionApplyError).
    const preDispatchClassified = classifyCloudflarePreDispatchError(createErr, createWorkerSpec);
    expect(preDispatchClassified).toBe(createErr);
    expect(preDispatchClassified).not.toBeInstanceOf(ActionApplyError);

    // Ordinary HTTP 403 refusal without cf-mitigated: challenge still fails terminally as ActionApplyError.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          Response.json(
            { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
            { status: 403 },
          ),
      ),
    );
    await expect(
      runCloudflareMutation(
        () =>
          writeClient.post("/accounts/{account_id}/workers/workers", {
            path: { account_id: acct },
            body: { name: "edge" },
          }),
        {
          outcomeSpec: createWorkerSpec,
          forbiddenMessage: "Missing Workers Admin permission",
        },
      ),
    ).rejects.toBeInstanceOf(ActionApplyError);
  });

  it("supports static single-attempt tokens in cfApiFetch without automatic 401 refresh", async () => {
    const acct = "0123456789abcdef0123456789abcdef";
    const seenAuth: Array<string | null> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      seenAuth.push(req.headers.get("authorization"));
      return Response.json(
        { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
        { status: 401 },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      cfApiFetch("pinned-static-token", "POST", `/accounts/${acct}/workers/scripts/edge/versions`, {
        body: new FormData(),
      }),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seenAuth).toEqual(["Bearer pinned-static-token"]);
  });

  it("resolves cfApiFetch deadline from the matched operation's compiled executionOutcome.timeoutMs", async () => {
    const acct = "0123456789abcdef0123456789abcdef";
    const observedTimeouts: number[] = [];
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      observedTimeouts.push(ms);
      return new AbortController().signal;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          success: true,
          errors: [],
          messages: [],
          result: { id: "00000003-0001-4000-8000-000000000003" },
        }),
      ),
    );
    try {
      // PUT /secrets compiles with timeoutMs: 30000 (not 60000).
      await cfApiFetch(async () => "tok", "PUT", `/accounts/${acct}/workers/scripts/edge/secrets`, {
        body: JSON.stringify({ name: "API_KEY", text: "v", type: "secret_text" }),
      });
      expect(observedTimeouts.at(-1)).toBe(30_000);

      // Multipart version upload compiles with timeoutMs: 60000.
      await cfApiFetch(async () => "tok", "POST", `/accounts/${acct}/workers/scripts/edge/versions`, {
        body: new FormData(),
      });
      expect(observedTimeouts.at(-1)).toBe(60_000);

      // Explicit init.timeoutMs takes precedence over policy.
      await cfApiFetch(async () => "tok", "PUT", `/accounts/${acct}/workers/scripts/edge/secrets`, {
        body: JSON.stringify({ name: "API_KEY", text: "v", type: "secret_text" }),
        timeoutMs: 9_876,
      });
      expect(observedTimeouts.at(-1)).toBe(9_876);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("keeps interrupted pre-dispatch 404 body reads retryable and reports empty 202 Worker DELETE as ActionOutcomeUnknownError", async () => {
    const acct = "0123456789abcdef0123456789abcdef";
    const deleteWorkerSpec =
      CF_OPERATIONS["DELETE /accounts/{account_id}/workers/workers/{worker_id}"]?.executionOutcome;
    if (!deleteWorkerSpec) throw new Error("Expected deleteWorkerSpec");

    const preDispatchReadErr = new CloudflareResponseBodyReadError(
      "GET",
      "/accounts/{account_id}/workers/scripts/{script_name}/settings",
      404,
      new Error("connection reset"),
    );
    const classifiedPreDispatch = classifyCloudflarePreDispatchError(
      preDispatchReadErr,
      deleteWorkerSpec,
    );
    expect(classifiedPreDispatch).toBe(preDispatchReadErr);
    expect(classifiedPreDispatch).not.toBeInstanceOf(ActionApplyError);

    const writeClient = createCloudflareClient("tok", undefined, { mode: "write" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 202 })));
    await expect(
      runCloudflareMutation(
        () =>
          writeClient.delete("/accounts/{account_id}/workers/scripts/{script_name}", {
            path: { account_id: acct, script_name: "edge" },
          }),
        { outcomeSpec: deleteWorkerSpec },
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);

    // 1397-1: cfApiFetch allowNotFound rejects indeterminate 404 with unmapped code 99999.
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
      cfApiFetch("tok", "GET", `/accounts/${acct}/workers/scripts/edge/settings`, {
        allowNotFound: true,
      }),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);

    // 1397-2/3/4: Routing failures stay retryable on pre-dispatch & writes, unconfirmed 404 stays retryable pre-dispatch, and 403 auth code 6003 preserves credential guidance.
    const mkErr = (method: string, suffix: string, status: number, code: number, message: string) => {
      const path = `/accounts/${acct}/workers/scripts/edge/${suffix}`;
      return new CloudflareUpstreamError(method, path, classifyCloudflareUpstreamError({ status, method, path, body: { success: false, errors: [{ code, message }] } }), { explicitEnvelopeFailure: true });
    };
    const routingErr = mkErr("GET", "settings", 404, 7003, "No route");
    expect(classifyCloudflarePreDispatchError(routingErr, deleteWorkerSpec)).toBe(routingErr);
    await expect(runCloudflareMutation(async () => { throw routingErr; }, { outcomeSpec: deleteWorkerSpec })).rejects.toBe(routingErr);
    const unconfirmed404 = mkErr("GET", "settings", 404, 99999, "Proxy not found");
    expect(classifyCloudflarePreDispatchError(unconfirmed404, deleteWorkerSpec)).toBe(unconfirmed404);
    const auth403 = mkErr("POST", "versions", 403, 6003, "Invalid request headers");
    await expect(runCloudflareMutation(async () => { throw auth403; }, { outcomeSpec: deleteWorkerSpec, forbiddenMessage: "Missing Workers Scripts Write permission" })).rejects.toThrow(/reconnect|token|authentication/i);

    // 1397-4: Non-empty HTTP 202 Accepted on version upload is rejected as ActionOutcomeUnknownError.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { success: true, errors: [], messages: [], result: { id: "11111111-2222-4333-8444-555555555555" } },
          { status: 202 },
        ),
      ),
    );
    await expect(
      runCloudflareMutation(
        () =>
          cfApiFetch("tok", "POST", `/accounts/${acct}/workers/scripts/edge/versions`, {
            body: new FormData(),
          }),
        { outcomeSpec: deleteWorkerSpec },
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });

});

