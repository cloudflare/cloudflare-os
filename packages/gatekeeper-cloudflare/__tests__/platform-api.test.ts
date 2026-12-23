import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCloudflareClient } from "../src/cloudflare-client.js";
import { CF_OPERATIONS, CF_SLICES } from "../src/metadata/generated/cf-catalog.js";
import {
  CloudflareUpstreamError,
  classifyCloudflareUpstreamError,
  isStructuredCloudflareErrorEnvelope,
} from "../src/metadata/remediation.js";
import {
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchAbortError,
  CloudflareResponseBodyReadError,
  CloudflareTransportError,
  cfApiFetch,
  classifyCloudflarePreDispatchError,
  runCloudflareMutation,
} from "../src/platform-api.js";

const ACCT = "0123456789abcdef0123456789abcdef";
const VERSIONS_PATH = `/accounts/${ACCT}/workers/scripts/edge/versions` as const;
const SECRETS_PATH = `/accounts/${ACCT}/workers/scripts/edge/secrets` as const;
const UPLOAD_SPEC =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!
    .executionOutcome!;
const PUT_SECRET_SPEC =
  CF_OPERATIONS["PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets"]!
    .executionOutcome!;
const DELETE_WORKER_SPEC =
  CF_OPERATIONS["DELETE /accounts/{account_id}/workers/scripts/{script_name}"]!.executionOutcome!;

const cfErrResp = (status: number, errors: ReadonlyArray<Record<string, unknown>>) =>
  Response.json({ success: false, errors }, { status });

describe("platform-api helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uploads multipart FormData without clobbering Content-Type and returns only validated { id }", async () => {
    let seenContentType: string | null = null;
    let seenRequestInstance = false;
    let seenInitPassed = false;
    let seenFormMetadata: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        seenRequestInstance = input instanceof Request;
        seenInitPassed = init !== undefined;
        const req = input instanceof Request ? input : new Request(input, init);
        seenContentType = req.headers.get("content-type");
        const form = await req.formData();
        const meta = form.get("metadata");
        seenFormMetadata = typeof meta === "string" ? meta : null;
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            messages: [],
            result: {
              id: "00000001-0001-4000-8000-000000000123",
              number: "not-a-number-unvalidated",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const fd = new FormData();
    fd.append("metadata", JSON.stringify({ main_module: "index.js" }));
    const res = await cfApiFetch(async () => "tok", "POST", VERSIONS_PATH, {
      body: fd,
      slice: CF_SLICES["worker-script"],
    });
    expect(res).toEqual({ id: "00000001-0001-4000-8000-000000000123" });
    expect("number" in res).toBe(false);
    expect(seenRequestInstance).toBe(true);
    expect(seenInitPassed).toBe(false);
    expect(seenContentType).toMatch(/^multipart\/form-data;\s*boundary=/i);
    expect(seenFormMetadata).toBe(JSON.stringify({ main_module: "index.js" }));
  });

  it("classifies upstream 403/10023 errors into CloudflareUpstreamError without raw message leakage", async () => {
    const CANARY = "SECRET_UPSTREAM_INTERNAL_DETAIL_9911";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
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
      await cfApiFetch(async () => "tok", "POST", VERSIONS_PATH, {
        slice: CF_SLICES["worker-script"],
        boundValues: { account_id: ACCT, script_name: "edge" },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CloudflareUpstreamError);
    const err = caught as CloudflareUpstreamError;
    expect(err.classification.kind).toBe("missing_permission");
    expect(err.classification.codes).toContain(10023);
    expect(err.message).not.toContain(CANARY);
    expect(JSON.stringify(err.classification)).not.toContain(CANARY);
  });

  it("retries GET cfApiFetch once on HTTP 401 but never auto-resends mutating POST on 401", async () => {
    const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
    const seenAuth: Array<string | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
        seenAuth.push(headers.get("authorization"));
        if (seenAuth.length === 1) {
          return new Response(
            JSON.stringify({
              success: false,
              errors: [{ code: 10000, message: "Authentication error" }],
            }),
            { status: 401 },
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            messages: [],
            result: { id: "00000002-0001-4000-8000-000000000001" },
          }),
          { status: 200 },
        );
      }),
    );

    const getter = async (opts?: { forceRefresh?: boolean; staleToken?: string }) => {
      tokenCalls.push(opts);
      return opts?.forceRefresh ? "fresh-tok" : "stale-tok";
    };
    const res = await cfApiFetch<{ id: string }>(
      getter,
      "GET",
      `/accounts/${ACCT}/workers/scripts/edge/settings`,
      { slice: CF_SLICES["worker-script"] },
    );
    expect(res?.id).toBe("00000002-0001-4000-8000-000000000001");
    expect(seenAuth).toEqual(["Bearer stale-tok", "Bearer fresh-tok"]);
    expect(tokenCalls).toEqual([
      { forceRefresh: false },
      { forceRefresh: true, staleToken: "stale-tok" },
    ]);

    // Mutating POST must not transparently refresh/resend on 401 so executionOutcome governs retry vs outcome-unknown
    tokenCalls.length = 0;
    seenAuth.length = 0;
    await expect(
      runCloudflareMutation(
        () =>
          cfApiFetch(getter, "POST", VERSIONS_PATH, {
            body: new FormData(),
            slice: CF_SLICES["worker-script"],
          }),
        {
          outcomeSpec: {
            ...UPLOAD_SPEC,
            retryableHttpStatuses: [429],
            outcomeUnknownHttpStatuses: [401, 408],
          },
        },
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    expect(seenAuth).toEqual(["Bearer stale-tok"]);
    expect(tokenCalls).toEqual([{ forceRefresh: false }]);
  });

  it("rejects invalid JSON or empty body in cfApiFetch without leaking raw upstream text", async () => {
    const SECRET = "SECRET_HTML_PROXY_BODY_7711";
    for (const resp of [
      new Response(`<html>${SECRET}</html>`, {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
      new Response("", { status: 200 }),
    ]) {
      vi.stubGlobal("fetch", vi.fn(async () => resp));
      let caught: unknown;
      try {
        await cfApiFetch(async () => "tok", "POST", VERSIONS_PATH, { body: new FormData() });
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

  it("wraps OAuth token failures as retryable CloudflareAuthUnavailableError and requires explicit outcomeSpec on runCloudflareMutation", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // Token provider rejection before fetch must stay retryable (NOT ActionOutcomeUnknownError)
    await expect(
      runCloudflareMutation(
        () =>
          cfApiFetch(
            async () => {
              throw new Error("OAuth token store offline");
            },
            "POST",
            VERSIONS_PATH,
            { body: new FormData() },
          ),
        { outcomeSpec: UPLOAD_SPEC },
      ),
    ).rejects.toBeInstanceOf(CloudflareAuthUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();

    // PUT /secrets and DELETE /secrets compile with non-idempotent claimBeforeApply + outcome-unknown on 5xx
    const delSecretSpec =
      CF_OPERATIONS[
        "DELETE /accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}"
      ]!.executionOutcome!;
    expect(PUT_SECRET_SPEC.claimBeforeApply).toBe(true);
    expect(PUT_SECRET_SPEC.retry5xx).toBe(false);
    expect(PUT_SECRET_SPEC.unknownOnPostDispatchTransportError).toBe(true);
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
        { outcomeSpec: PUT_SECRET_SPEC },
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });

  it("handles HTTP 200 explicit envelope failures, rate limits, and outcome-unknown 202/303/408 in classifier and runCloudflareMutation", async () => {
    const mkSecretErr = (status: number, code: number, message: string) =>
      new CloudflareUpstreamError(
        "PUT",
        SECRETS_PATH,
        classifyCloudflareUpstreamError({
          status,
          method: "PUT",
          path: SECRETS_PATH,
          body: { success: false, errors: [{ code, message }] },
        }),
        { explicitEnvelopeFailure: true },
      );

    // HTTP 200 explicit envelope failure -> ActionApplyError; HTTP 200 rate limit -> retryable
    await expect(
      runCloudflareMutation(
        async () => {
          throw mkSecretErr(200, 99999, "Custom refusal");
        },
        { outcomeSpec: PUT_SECRET_SPEC },
      ),
    ).rejects.toBeInstanceOf(ActionApplyError);
    const rateLimit200 = mkSecretErr(200, 971, "Too many requests");
    await expect(
      runCloudflareMutation(
        async () => {
          throw rateLimit200;
        },
        { outcomeSpec: PUT_SECRET_SPEC },
      ),
    ).rejects.toBe(rateLimit200);

    // HTTP 408, 303, 202, and malformed HTTP 200 { success: false, errors: [] } -> outcome-unknown in BOTH classifier and mutation runner
    for (const [status, body] of [
      [408, { success: false, errors: [{ code: 971, message: "Timeout" }] }],
      [303, { success: false, errors: [{ code: 971, message: "Redirect" }] }],
      [202, undefined],
      [202, { success: false, errors: [{ code: 971, message: "Accepted" }] }],
      [200, { success: false, errors: [] }],
    ] as const) {
      const classified = classifyCloudflareUpstreamError({
        status,
        method: "POST",
        path: VERSIONS_PATH,
        body,
      });
      expect(classified.action, `HTTP ${status}`).toBe("verify_state");
      expect(classified.retryable, `HTTP ${status}`).toBe(false);
      await expect(
        runCloudflareMutation(
          async () => {
            throw new CloudflareUpstreamError("POST", VERSIONS_PATH, classified, {
              explicitEnvelopeFailure: isStructuredCloudflareErrorEnvelope(body),
            });
          },
          { outcomeSpec: UPLOAD_SPEC },
        ),
      ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    }
  });

  it("distinguishes pre-dispatch abort from post-dispatch abort in cfApiFetch and runCloudflareMutation", async () => {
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

    // Pre-dispatch abort stays retryable (throws CloudflarePreDispatchAbortError)
    await expect(
      runCloudflareMutation(
        () =>
          cfApiFetch(async () => "tok", "PUT", "/accounts/acct/workers/scripts/edge/secrets", {
            signal: aborted.signal,
          }),
        { outcomeSpec: PUT_SECRET_SPEC },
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
        { outcomeSpec: PUT_SECRET_SPEC },
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });

  it("rejects traversal, query, fragment, backslash, and control-char paths in cfApiFetch before calling fetch", async () => {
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
      await expect(cfApiFetch(async () => "tok", "GET", badPath)).rejects.toThrow(
        /Cloudflare API path/,
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not force-refresh in cfApiFetch on rate-limit 971, routing failure 7000/7003, or non-JSON 401", async () => {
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
          `/accounts/${ACCT}/workers/scripts/edge`,
        ),
      ).rejects.toBeInstanceOf(CloudflareUpstreamError);
      expect(tokenCalls).toEqual([{ forceRefresh: false }]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("passes HTTP status from CloudflareResponseBodyReadError into mutation outcome classification", async () => {
    const throwReadErr = (status: number) =>
      runCloudflareMutation(
        async () => {
          throw new CloudflareResponseBodyReadError(
            status,
            "POST",
            "/accounts/{account_id}/workers/scripts/{script_name}/versions",
            `Response body read failed (HTTP ${status})`,
          );
        },
        { outcomeSpec: UPLOAD_SPEC },
      );

    for (const status of [401, 429]) {
      await expect(throwReadErr(status)).rejects.toBeInstanceOf(CloudflareResponseBodyReadError);
    }
    await expect(throwReadErr(400)).rejects.toBeInstanceOf(ActionApplyError);
    await expect(throwReadErr(502)).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });

  it("preserves declared media types for Blob and URLSearchParams bodies while defaulting string bodies to application/json", async () => {
    const seenContentTypes: Array<string | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        seenContentTypes.push(req.headers.get("content-type"));
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: { id: "00000003-0001-4000-8000-000000000004", name: "K", type: "secret_text" },
        });
      }),
    );

    const multipartBlob = new Blob(["--b\r\n--b--"], { type: "multipart/form-data; boundary=b" });
    await cfApiFetch("tok", "POST", VERSIONS_PATH, { body: multipartBlob });
    await cfApiFetch("tok", "POST", VERSIONS_PATH, { body: new URLSearchParams({ a: "1" }) });
    await cfApiFetch("tok", "PUT", SECRETS_PATH, {
      body: JSON.stringify({ name: "K", text: "v", type: "secret_text" }),
    });

    expect(seenContentTypes[0]).toBe("multipart/form-data; boundary=b");
    expect(seenContentTypes[1]).toMatch(/^application\/x-www-form-urlencoded/i);
    expect(seenContentTypes[2]).toBe("application/json");
  });

  it("keeps cf-mitigated: challenge retryable, preserves ambiguous 403/10000 enablement guidance, and applies forbiddenMessage on confirmed 403/10023", async () => {
    const createWorkerSpec =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers"]!.executionOutcome!;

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
          path: { account_id: ACCT },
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
    form.append(
      "metadata",
      new Blob([JSON.stringify({ main_module: "index.js" })], { type: "application/json" }),
      "metadata.json",
    );
    const uploadErr = await runCloudflareMutation(
      () => cfApiFetch(async () => "tok", "POST", VERSIONS_PATH, { body: form }),
      {
        outcomeSpec: UPLOAD_SPEC,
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

    // Ambiguous HTTP 403/10000 fails terminally as ActionApplyError while preserving enablement guidance.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => cfErrResp(403, [{ code: 10000, message: "Authentication error" }])),
    );
    const ambiguous403 = await runCloudflareMutation(
      () =>
        writeClient.post("/accounts/{account_id}/workers/workers", {
          path: { account_id: ACCT },
          body: { name: "edge" },
        }),
      {
        outcomeSpec: createWorkerSpec,
        forbiddenMessage: "Missing Workers Admin permission",
      },
    ).then(
      () => null,
      (e) => e,
    );
    expect(ambiguous403).toBeInstanceOf(ActionApplyError);
    expect((ambiguous403 as Error).message).not.toBe("Missing Workers Admin permission");
    expect((ambiguous403 as Error).message).toMatch(/enable|not enabled|plan/i);

    // Exact-code HTTP 403/10023 applies forbiddenMessage override.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => cfErrResp(403, [{ code: 10023, message: "Forbidden" }])),
    );
    await expect(
      runCloudflareMutation(
        () =>
          writeClient.post("/accounts/{account_id}/workers/workers", {
            path: { account_id: ACCT },
            body: { name: "edge" },
          }),
        {
          outcomeSpec: createWorkerSpec,
          forbiddenMessage: "Missing Workers Admin permission",
        },
      ),
    ).rejects.toThrow("Missing Workers Admin permission");
  });

  it("supports static single-attempt tokens in cfApiFetch without automatic 401 refresh", async () => {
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
      cfApiFetch("pinned-static-token", "POST", VERSIONS_PATH, { body: new FormData() }),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seenAuth).toEqual(["Bearer pinned-static-token"]);
  });

  it("resolves cfApiFetch deadline from the matched operation's compiled executionOutcome.timeoutMs", async () => {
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
          result: {
            id: "00000003-0001-4000-8000-000000000003",
            name: "API_KEY",
            type: "secret_text",
          },
        }),
      ),
    );
    try {
      // PUT /secrets compiles with timeoutMs: 30000 (not 60000).
      await cfApiFetch(async () => "tok", "PUT", SECRETS_PATH, {
        body: JSON.stringify({ name: "API_KEY", text: "v", type: "secret_text" }),
      });
      expect(observedTimeouts.at(-1)).toBe(30_000);

      // Multipart version upload compiles with timeoutMs: 60000.
      await cfApiFetch(async () => "tok", "POST", VERSIONS_PATH, { body: new FormData() });
      expect(observedTimeouts.at(-1)).toBe(60_000);

      // Explicit init.timeoutMs takes precedence over policy.
      await cfApiFetch(async () => "tok", "PUT", SECRETS_PATH, {
        body: JSON.stringify({ name: "API_KEY", text: "v", type: "secret_text" }),
        timeoutMs: 9_876,
      });
      expect(observedTimeouts.at(-1)).toBe(9_876);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("keeps interrupted pre-dispatch 404 body reads retryable and reports empty or non-empty 202 as ActionOutcomeUnknownError", async () => {
    const preDispatchReadErr = new CloudflareResponseBodyReadError(
      404,
      "GET",
      "/accounts/{account_id}/workers/scripts/{script_name}/settings",
      "Response body read failed (HTTP 404)",
    );

    const classifiedPreDispatch = classifyCloudflarePreDispatchError(
      preDispatchReadErr,
      DELETE_WORKER_SPEC,
    );
    expect(classifiedPreDispatch).toBe(preDispatchReadErr);
    expect(classifiedPreDispatch).not.toBeInstanceOf(ActionApplyError);

    // An interrupted 404 body read during a mutation cannot confirm a resource-not-found code, so it stays retryable.
    const mutationRead404Err = new CloudflareResponseBodyReadError(
      404,
      "POST",
      VERSIONS_PATH,
      "Response body read failed (HTTP 404)",
    );
    await expect(
      runCloudflareMutation(
        async () => {
          throw mutationRead404Err;
        },
        { outcomeSpec: DELETE_WORKER_SPEC },
      ),
    ).rejects.toBe(mutationRead404Err);

    // By contrast, a confirmed Cloudflare 404 (10007 worker not found) still fails terminally as ActionApplyError.
    const confirmed404Err = new CloudflareUpstreamError(
      "POST",
      VERSIONS_PATH,
      classifyCloudflareUpstreamError({
        status: 404,
        method: "POST",
        path: VERSIONS_PATH,
        body: { success: false, errors: [{ code: 10007, message: "Script not found" }] },
      }),
      { explicitEnvelopeFailure: true },
    );
    await expect(
      runCloudflareMutation(
        async () => {
          throw confirmed404Err;
        },
        { outcomeSpec: DELETE_WORKER_SPEC },
      ),
    ).rejects.toBeInstanceOf(ActionApplyError);

    const writeClient = createCloudflareClient("tok", undefined, { mode: "write" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 202 })));
    await expect(
      runCloudflareMutation(
        () =>
          writeClient.delete("/accounts/{account_id}/workers/scripts/{script_name}", {
            path: { account_id: ACCT, script_name: "edge" },
          }),
        { outcomeSpec: DELETE_WORKER_SPEC },
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);

    // cfApiFetch allowNotFound rejects indeterminate 404 with unmapped code 99999.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => cfErrResp(404, [{ code: 99999, message: "Proxy not found" }])),
    );
    await expect(
      cfApiFetch("tok", "GET", `/accounts/${ACCT}/workers/scripts/edge/settings`, {
        allowNotFound: true,
      }),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);

    // Routing failures stay retryable on pre-dispatch & writes, unconfirmed 404 stays retryable pre-dispatch, and 403 auth code 6003 preserves credential guidance.
    const mkErr = (method: string, suffix: string, status: number, code: number, message: string) => {
      const path = `/accounts/${ACCT}/workers/scripts/edge/${suffix}`;
      return new CloudflareUpstreamError(
        method,
        path,
        classifyCloudflareUpstreamError({
          status,
          method,
          path,
          body: { success: false, errors: [{ code, message }] },
        }),
        { explicitEnvelopeFailure: true },
      );
    };
    const routingErr = mkErr("GET", "settings", 404, 7003, "No route");
    expect(classifyCloudflarePreDispatchError(routingErr, DELETE_WORKER_SPEC)).toBe(routingErr);
    await expect(
      runCloudflareMutation(
        async () => {
          throw routingErr;
        },
        { outcomeSpec: DELETE_WORKER_SPEC },
      ),
    ).rejects.toBe(routingErr);
    const unconfirmed404 = mkErr("GET", "settings", 404, 99999, "Proxy not found");
    expect(classifyCloudflarePreDispatchError(unconfirmed404, DELETE_WORKER_SPEC)).toBe(
      unconfirmed404,
    );
    const auth403 = mkErr("POST", "versions", 403, 6003, "Invalid request headers");
    await expect(
      runCloudflareMutation(
        async () => {
          throw auth403;
        },
        {
          outcomeSpec: DELETE_WORKER_SPEC,
          forbiddenMessage: "Missing Workers Scripts Write permission",
        },
      ),
    ).rejects.toThrow(/reconnect|token|authentication/i);

    // Non-empty HTTP 202 Accepted on version upload is rejected as ActionOutcomeUnknownError.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          {
            success: true,
            errors: [],
            messages: [],
            result: { id: "11111111-2222-4333-8444-555555555555" },
          },
          { status: 202 },
        ),
      ),
    );
    await expect(
      runCloudflareMutation(
        () => cfApiFetch("tok", "POST", VERSIONS_PATH, { body: new FormData() }),
        { outcomeSpec: DELETE_WORKER_SPEC },
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });

  it("sanitizes post-dispatch fetch transport rejections and custom abort reasons in cfApiFetch", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const secretReason = new Error(
          `aborted https://api.cloudflare.com/client/v4/accounts/${ACCT}/workers/scripts/edge/settings Bearer secret-tok-777`,
        );
        controller.abort(secretReason);
        throw secretReason;
      }),
    );

    const readErr = await cfApiFetch("secret-tok-777", "GET", `/accounts/${ACCT}/workers/scripts/edge/settings`, {
      signal: controller.signal,
    }).catch((e: unknown) => e);
    expect(readErr).toBeInstanceOf(CloudflareTransportError);
    expect((readErr as CloudflareTransportError).failureKind).toBe("aborted");
    expect((readErr as CloudflareTransportError).mayHaveMutated).toBe(false);
    expect((readErr as Error).message).not.toContain(ACCT);
    expect((readErr as Error).message).not.toContain("secret-tok-777");
    const preDispatchClassified = classifyCloudflarePreDispatchError(readErr, DELETE_WORKER_SPEC);
    expect(preDispatchClassified).toBe(readErr);
    expect(preDispatchClassified).not.toBeInstanceOf(ActionApplyError);
    expect(preDispatchClassified.message).not.toContain("secret-tok-777");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw Object.assign(new Error(`timeout for ${ACCT} Bearer secret-tok-777`), {
          name: "TimeoutError",
        });
      }),
    );
    const writeErr = await cfApiFetch("secret-tok-777", "POST", VERSIONS_PATH, {
      body: new FormData(),
    }).catch((e: unknown) => e);
    expect(writeErr).toBeInstanceOf(CloudflareTransportError);
    expect((writeErr as CloudflareTransportError).failureKind).toBe("timeout");
    expect((writeErr as CloudflareTransportError).mayHaveMutated).toBe(true);
    expect((writeErr as Error).message).not.toContain(ACCT);
    expect((writeErr as Error).message).not.toContain("secret-tok-777");
    await expect(
      runCloudflareMutation(
        () => cfApiFetch("secret-tok-777", "POST", VERSIONS_PATH, { body: new FormData() }),
        { outcomeSpec: UPLOAD_SPEC },
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });
});
