import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { GLOBAL_SUBRESOURCE_ID } from "@gadgets/gatekeeper-kit/subresource-ids";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  base64ToUint8Array,
  cfApiFetch,
  cfApiFetchRawBytes,
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchAbortError,
  MAX_SCRIPT_CONTENT_BYTES,
  MAX_VERSION_MODULES_RESPONSE_BYTES as PLATFORM_MAX_VERSION_MODULES_RESPONSE_BYTES,
  parseVersionModulesContent,
  parseWorkerScriptContent,
  previewTextForApproval,
  probeCloudflareSubresourceAccess,
  runCloudflareMutation,
  uint8ArrayToBase64,
} from "../src/platform-api.js";
import { MAX_VERSION_MODULES_RESPONSE_BYTES } from "../src/cloudflare-client.js";
import { CF_OPERATIONS, CF_SLICES } from "../src/metadata/generated/cf-catalog.js";
import {
  classifyCloudflareUpstreamError,
  CloudflareUpstreamError,
} from "../src/metadata/remediation.js";
describe("platform-api helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("truncates long approval previews and reports description completeness", () => {
    expect(previewTextForApproval("short", 10)).toEqual({ preview: "short", complete: true });
    const long = previewTextForApproval("a".repeat(20), 10);
    expect(long.complete).toBe(false);
    expect(long.preview).toContain("aaaaaaaaaa");
    expect(long.preview).toContain("truncated 10 characters");
  });

  it("sends FormData bodies without overriding multipart Content-Type boundary", async () => {
    let seenContentType: string | undefined;
    let seenBodyIsFormData = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        seenContentType = new Headers(init?.headers).get("content-type") ?? undefined;
        seenBodyIsFormData = init?.body instanceof FormData;
        return new Response(
          JSON.stringify({
            success: true,
            result: { id: "ver-123", number: 1 },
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

    expect(res.id).toBe("ver-123");
    expect(seenBodyIsFormData).toBe(true);
    expect(seenContentType).toBeUndefined();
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

  it("fails closed on 5xx/transport errors in probeCloudflareSubresourceAccess and denies 403/404", async () => {
    const workerId = "11111111-2222-3333-4444-555555555555";
    const sub = `account/0123456789abcdef0123456789abcdef/worker/${workerId}`;
    const seenUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        seenUrls.push(input instanceof Request ? input.url : String(input));
        return new Response(
          JSON.stringify({ success: true, result: { id: workerId, name: "billing-worker" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", sub)).toBe(true);
    expect(seenUrls).toEqual([
      `https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/workers/workers/${workerId}`,
    ]);

    // Mismatched immutable Worker ID (e.g. a mutable script name or replaced Worker) -> deny
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              success: true,
              result: { id: "99999999-2222-3333-4444-555555555555", name: "billing-worker" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    expect(await probeCloudflareSubresourceAccess("tok", sub)).toBe(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ success: false, errors: [{ code: 10000, message: "Forbidden" }] }),
            {
              status: 403,
              headers: { "content-type": "application/json" },
            },
          ),
      ),
    );
    expect(await probeCloudflareSubresourceAccess("tok", sub)).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("server down", { status: 503 })),
    );
    await expect(probeCloudflareSubresourceAccess("tok", sub)).rejects.toThrow(/Indeterminate/);
  });

  it("rejects malformed, namespaced, global, or extra-fragment subresource shapes before contacting Cloudflare", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const invalidIds = [
      GLOBAL_SUBRESOURCE_ID,
      "unknown/foo",
      "account/not-a-32-hex-id",
      "account/0123456789abcdef0123456789abcdef/worker/billing/extra/child",
      "account/0123456789abcdef0123456789abcdef/worker-content/billing/extra/child",
      "account/0123456789abcdef0123456789abcdef/unknown/billing",
      "ns/account/0123456789abcdef0123456789abcdef",
      "account/0123456789abcdef0123456789abcdef/worker/billing/version/v1",
    ];
    for (const id of invalidIds) {
      expect(await probeCloudflareSubresourceAccess("tok", id)).toBe(false);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("verifies content-read permission for worker-content subresources via immutable Worker ID check + script source download (#1397.4)", async () => {
    const acct = "0123456789abcdef0123456789abcdef";
    const workerId = "11111111-2222-3333-4444-555555555555";
    const contentSub = `account/${acct}/worker-content/${workerId}`;

    // 1. Metadata-only OAuth grant: Worker lookup succeeds, Download Worker Script returns 403 -> deny
    const seenUrls1: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        seenUrls1.push(url);
        if (url.endsWith(`/workers/workers/${workerId}`)) {
          return new Response(
            JSON.stringify({ success: true, result: { id: workerId, name: "billing-worker" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/workers/scripts/billing-worker")) {
          return new Response(
            JSON.stringify({ success: false, errors: [{ code: 10000, message: "Forbidden" }] }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Unexpected", { status: 500 });
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", contentSub)).toBe(false);
    expect(seenUrls1).toEqual([
      `https://api.cloudflare.com/client/v4/accounts/${acct}/workers/workers/${workerId}`,
      `https://api.cloudflare.com/client/v4/accounts/${acct}/workers/scripts/billing-worker`,
    ]);

    // 2. Content-read grant: Worker lookup succeeds and Download Worker Script returns 200 JS -> allow & cancel body stream without buffering
    const seenUrls2: string[] = [];
    let bodyCancelled = false;
    let bodyRead = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        seenUrls2.push(url);
        if (url.endsWith(`/workers/workers/${workerId}`)) {
          return new Response(
            JSON.stringify({ success: true, result: { id: workerId, name: "billing-worker" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/workers/scripts/billing-worker")) {
          const stream = new ReadableStream<Uint8Array>(
            {
              pull() {
                bodyRead = true;
              },
              cancel() {
                bodyCancelled = true;
              },
            },
            { highWaterMark: 0 },
          );
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "application/javascript+module" },
          });
        }
        return new Response("Unexpected", { status: 500 });
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", contentSub)).toBe(true);
    expect(bodyCancelled).toBe(true);
    expect(bodyRead).toBe(false);
    expect(seenUrls2).toEqual([
      `https://api.cloudflare.com/client/v4/accounts/${acct}/workers/workers/${workerId}`,
      `https://api.cloudflare.com/client/v4/accounts/${acct}/workers/scripts/billing-worker`,
    ]);

    // 3. 0-version Worker: Worker lookup succeeds, Download Worker Script and /versions/latest both return 404 -> deny
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${workerId}`)) {
          return new Response(
            JSON.stringify({ success: true, result: { id: workerId, name: "zero-ver" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (
          url.endsWith("/workers/scripts/zero-ver") ||
          url.endsWith(`/workers/workers/${workerId}/versions/latest`)
        ) {
          return new Response(
            JSON.stringify({ success: false, errors: [{ code: 10007, message: "Not found" }] }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Unexpected", { status: 500 });
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", contentSub)).toBe(false);

    // 3b. 1+-version / 0-deployment Worker: Download Worker Script returns 404, /versions/latest returns 200 -> allow
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${workerId}`)) {
          return new Response(
            JSON.stringify({ success: true, result: { id: workerId, name: "undeployed-ver" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/workers/scripts/undeployed-ver")) {
          return new Response(
            JSON.stringify({ success: false, errors: [{ code: 10007, message: "Not found" }] }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith(`/workers/workers/${workerId}/versions/latest`)) {
          return new Response(
            JSON.stringify({ success: true, result: { id: "ver-1", number: 1 } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Unexpected", { status: 500 });
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", contentSub)).toBe(true);

    // 3c. 1+-version / 0-deployment Worker with metadata-only token: Download Worker Script returns 404, /versions/latest returns 403 -> deny
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${workerId}`)) {
          return new Response(
            JSON.stringify({ success: true, result: { id: workerId, name: "undeployed-ver" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/workers/scripts/undeployed-ver")) {
          return new Response(
            JSON.stringify({ success: false, errors: [{ code: 10007, message: "Not found" }] }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith(`/workers/workers/${workerId}/versions/latest`)) {
          return new Response(
            JSON.stringify({ success: false, errors: [{ code: 10000, message: "Forbidden" }] }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Unexpected", { status: 500 });
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", contentSub)).toBe(false);
    // 4. Confirmed 401 code 10023 on Download Worker Script -> deny without force-refresh
    const tokenCalls: Array<{ forceRefresh?: boolean } | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${workerId}`)) {
          return new Response(
            JSON.stringify({ success: true, result: { id: workerId, name: "billing-worker" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/workers/scripts/billing-worker")) {
          return new Response(
            JSON.stringify({ success: false, errors: [{ code: 10023, message: "Not authorized" }] }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Unexpected", { status: 500 });
      }),
    );
    expect(
      await probeCloudflareSubresourceAccess(async (opts) => {
        tokenCalls.push(opts);
        return "tok";
      }, contentSub),
    ).toBe(false);
    expect(tokenCalls.every((c) => !c?.forceRefresh)).toBe(true);

    // 5. Unexpected 200 text/html on Download Worker Script -> fail closed (throw indeterminate)
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${workerId}`)) {
          return new Response(
            JSON.stringify({ success: true, result: { id: workerId, name: "billing-worker" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/workers/scripts/billing-worker")) {
          return new Response("<html>proxy error</html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        return new Response("Unexpected", { status: 500 });
      }),
    );
    await expect(probeCloudflareSubresourceAccess("tok", contentSub)).rejects.toThrow(
      /Indeterminate/,
    );
  });
  it("retries cfApiFetch once with forceRefresh/staleToken on HTTP 401", async () => {
    const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
    const seenAuth: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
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
        return new Response(JSON.stringify({ success: true, result: { id: "ver-refreshed" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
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
    expect(res.id).toBe("ver-refreshed");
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

  it("retries probeCloudflareSubresourceAccess on 401 and returns false if tokenGetter yields null", async () => {
    const workerId = "11111111-2222-3333-4444-555555555555";
    const sub = `account/0123456789abcdef0123456789abcdef/worker/${workerId}`;
    const seenAuth: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const auth = req.headers.get("authorization") ?? "";
        seenAuth.push(auth);
        if (auth === "Bearer expired-tok") {
          return new Response(
            JSON.stringify({ success: false, errors: [{ code: 10000, message: "Unauthorized" }] }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ success: true, result: { id: workerId, name: "billing-worker" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    expect(
      await probeCloudflareSubresourceAccess(
        async (opts) => (opts?.forceRefresh ? "fresh-tok" : "expired-tok"),
        sub,
      ),
    ).toBe(true);
    expect(seenAuth).toEqual(["Bearer expired-tok", "Bearer fresh-tok"]);

    // Grant died on refresh -> returns null -> treated as denied (false), not thrown
    expect(
      await probeCloudflareSubresourceAccess(
        async (opts) => (opts?.forceRefresh ? null : "expired-tok"),
        sub,
      ),
    ).toBe(false);
  });

  it("returns false when forceRefresh clears dead credentials, but throws when Cloudflare still returns 401 with a live refreshed token", async () => {
    const sub = "account/0123456789abcdef0123456789abcdef/worker/edge";
    // Case 1: initial token gets 401, forceRefresh sees invalid_grant and returns null -> definite deny (false).
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ success: false, errors: [{ code: 10000 }] }), {
            status: 401,
          }),
      ),
    );
    const clearedResult = await probeCloudflareSubresourceAccess(
      async (opts) => (opts?.forceRefresh ? null : "expired-token"),
      sub,
    );
    expect(clearedResult).toBe(false);

    // Case 2: initial token gets 401, forceRefresh returns a fresh token, and Cloudflare STILL returns 401 -> indeterminate throw!
    await expect(
      probeCloudflareSubresourceAccess(
        async (opts) => (opts?.forceRefresh ? "fresh-token" : "stale-token"),
        sub,
      ),
    ).rejects.toThrow(/Indeterminate Cloudflare observer probe error/);
  });

  it("enforces redirect: manual and timeoutMs in cfApiFetch", async () => {
    let seenRedirect: RequestInit["redirect"];
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        seenRedirect = init?.redirect;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
          });
        });
      }),
    );

    await expect(
      cfApiFetch(
        async () => "tok",
        "POST",
        "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge/versions",
        {
          timeoutMs: 25,
        },
      ),
    ).rejects.toThrow();
    expect(seenRedirect).toBe("manual");
  });
  it("parseWorkerScriptContent parses multipart ES modules (JS, JSON, binary .wasm)", async () => {
    const fd = new FormData();
    fd.append(
      "index.js",
      new File(['export default { fetch() { return new Response("ok"); } };'], "index.js", {
        type: "application/javascript+module",
      }),
    );
    fd.append(
      "config.json",
      new File(['{"env":"prod"}'], "config.json", { type: "application/json" }),
    );
    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    fd.append("helper.wasm", new File([wasmBytes], "helper.wasm", { type: "application/wasm" }));

    const encoded = new Response(fd);
    const contentType = encoded.headers.get("content-type");
    const bytes = new Uint8Array(await encoded.arrayBuffer());

    const parsed = await parseWorkerScriptContent("edge-worker", contentType, bytes);
    expect(parsed.scriptName).toBe("edge-worker");
    expect(parsed.format).toBe("multipart");
    expect(parsed.contentType).toBe("multipart/form-data");
    expect(parsed.totalBytes).toBe(58 + 14 + 8);
    expect(parsed.modules).toHaveLength(3);

    expect(parsed.modules[0]).toEqual({
      filename: "index.js",
      contentType: "application/javascript+module",
      sizeBytes: 58,
      content: 'export default { fetch() { return new Response("ok"); } };',
      isBinary: false,
    });
    expect(parsed.modules[1]).toEqual({
      filename: "config.json",
      contentType: "application/json",
      sizeBytes: 14,
      content: '{"env":"prod"}',
      isBinary: false,
    });
    expect(parsed.modules[2]).toEqual({
      filename: "helper.wasm",
      contentType: "application/wasm",
      sizeBytes: 8,
      isBinary: true,
    });
    expect("content" in parsed.modules[2]!).toBe(false);
  });

  it("parseWorkerScriptContent infers module media type when Cloudflare omits filename= in multipart parts", async () => {
    const fd = new FormData();
    fd.append("index.js", 'export default { fetch() { return new Response("live"); } };');
    fd.append("notes", "plain note without extension");
    const encoded = new Response(fd);
    const bytes = new Uint8Array(await encoded.arrayBuffer());
    const parsed = await parseWorkerScriptContent(
      "live-worker",
      encoded.headers.get("content-type"),
      bytes,
    );
    expect(parsed.totalBytes).toBe(60 + 28);
    expect(parsed.modules).toEqual([
      {
        filename: "index.js",
        contentType: "application/javascript+module",
        sizeBytes: 60,
        content: 'export default { fetch() { return new Response("live"); } };',
        isBinary: false,
      },
      {
        filename: "notes",
        contentType: "text/plain",
        sizeBytes: 28,
        content: "plain note without extension",
        isBinary: false,
      },
    ]);
  });

  it("parseWorkerScriptContent parses single-file JS and 0-byte empty body", async () => {
    const jsBytes = new TextEncoder().encode("addEventListener('fetch', () => {});");
    const jsParsed = await parseWorkerScriptContent(
      "legacy-worker",
      "application/javascript; charset=utf-8",
      jsBytes,
    );
    expect(jsParsed).toEqual({
      scriptName: "legacy-worker",
      format: "javascript",
      contentType: "application/javascript",
      totalBytes: jsBytes.byteLength,
      modules: [
        {
          filename: "legacy-worker.js",
          contentType: "application/javascript",
          sizeBytes: jsBytes.byteLength,
          content: "addEventListener('fetch', () => {});",
          isBinary: false,
        },
      ],
    });

    const emptyParsed = await parseWorkerScriptContent(
      "empty-worker",
      "application/javascript",
      new Uint8Array(0),
    );
    expect(emptyParsed).toEqual({
      scriptName: "empty-worker",
      format: "empty",
      totalBytes: 0,
      modules: [],
    });
  });

  it("cfApiFetchRawBytes returns null on 404 when allowNotFound is true", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Not Found", { status: 404 })),
    );

    const res = await cfApiFetchRawBytes(
      async () => "tok",
      "GET",
      "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge",
      { allowNotFound: true, slice: CF_SLICES["worker-script"] },
    );
    expect(res).toBeNull();
  });

  it("cfApiFetchRawBytes rejects oversized responses exceeding maxBytes without leaking body", async () => {
    expect(MAX_SCRIPT_CONTENT_BYTES).toBe(2 * 1024 * 1024);
    const SECRET = "SECRET_RAW_SCRIPT_LEAK_9911";
    const oversized = new TextEncoder().encode(SECRET + "a".repeat(2048));
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(oversized, {
            status: 200,
            headers: { "content-type": "application/javascript" },
          }),
      ),
    );

    let caught: unknown;
    try {
      await cfApiFetchRawBytes(
        async () => "tok",
        "GET",
        "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge",
        { maxBytes: 1024 },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("1024 byte limit");
    expect((caught as Error).message).not.toContain(SECRET);
  });

  it("cfApiFetchRawBytes retries once on 401 and classifies non-2xx errors safely", async () => {
    const seenAuth: string[] = [];
    const tokenCalls: Array<{ forceRefresh?: boolean; staleToken?: string } | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const auth = headers.get("Authorization") ?? "";
        seenAuth.push(auth);
        if (auth === "Bearer stale-tok") {
          return new Response(
            JSON.stringify({ success: false, errors: [{ code: 10000, message: "Auth error" }] }),
            { status: 401, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("export default {};", {
          status: 200,
          headers: { "content-type": "application/javascript+module" },
        });
      }),
    );

    const res = await cfApiFetchRawBytes(
      async (opts) => {
        tokenCalls.push(opts);
        return opts?.forceRefresh ? "fresh-tok" : "stale-tok";
      },
      "GET",
      "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge",
      { slice: CF_SLICES["worker-script"] },
    );
    expect(seenAuth).toEqual(["Bearer stale-tok", "Bearer fresh-tok"]);
    expect(tokenCalls).toEqual([
      { forceRefresh: false },
      { forceRefresh: true, staleToken: "stale-tok" },
    ]);
    expect(new TextDecoder().decode(res.bytes)).toBe("export default {};");

    const SECRET = "SECRET_UPSTREAM_RAW_DETAIL_8822";
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ success: false, errors: [{ code: 10023, message: SECRET }] }),
            { status: 403, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    let err: unknown;
    try {
      await cfApiFetchRawBytes(
        async () => "tok",
        "GET",
        "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge",
        {
          slice: CF_SLICES["worker-script"],
          boundValues: { account_id: "0123456789abcdef0123456789abcdef", script_name: "edge" },
        },
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CloudflareUpstreamError);
    expect((err as CloudflareUpstreamError).classification.kind).toBe("missing_permission");
    expect(JSON.stringify((err as CloudflareUpstreamError).classification)).not.toContain(SECRET);
  });

  it("cfApiFetchRawBytes enforces redirect: manual and timeoutMs", async () => {
    let seenRedirect: RequestInit["redirect"];
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        seenRedirect = init?.redirect;
        const { promise, reject } = Promise.withResolvers<Response>();
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
        });
        return promise;
      }),
    );

    await expect(
      cfApiFetchRawBytes(
        async () => "tok",
        "GET",
        "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge",
        { timeoutMs: 25 },
      ),
    ).rejects.toThrow();
    expect(seenRedirect).toBe("manual");
  });

  it("round-trips binary buffers >64 KiB through uint8ArrayToBase64 and base64ToUint8Array", () => {
    const original = new Uint8Array(70_000);
    for (let i = 0; i < original.length; i++) {
      original[i] = (i * 31 + 7) & 0xff;
    }
    const encoded = uint8ArrayToBase64(original);
    const decoded = base64ToUint8Array(encoded);
    expect(decoded).toEqual(original);
  });

  it("parseVersionModulesContent decodes base64 ES/JSON/binary modules and enforces MAX_SCRIPT_CONTENT_BYTES", () => {
    const jsBytes = new TextEncoder().encode(
      "export default { fetch() { return new Response('v1'); } };",
    );
    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const parsed = parseVersionModulesContent({
      scriptName: "edge",
      versionId: "ver-0001",
      mainModule: "index.js",
      modules: [
        {
          name: "index.js",
          content_type: "application/javascript+module",
          content_base64: uint8ArrayToBase64(jsBytes),
        },
        {
          name: "helper.wasm",
          content_type: "application/wasm",
          content_base64: uint8ArrayToBase64(wasmBytes),
        },
      ],
    });
    expect(parsed.versionId).toBe("ver-0001");
    expect(parsed.mainModule).toBe("index.js");
    expect(parsed.format).toBe("multipart");
    expect(parsed.totalBytes).toBe(jsBytes.byteLength + wasmBytes.byteLength);
    expect(parsed.modules).toEqual([
      {
        filename: "index.js",
        contentType: "application/javascript+module",
        sizeBytes: jsBytes.byteLength,
        content: "export default { fetch() { return new Response('v1'); } };",
        isBinary: false,
      },
      {
        filename: "helper.wasm",
        contentType: "application/wasm",
        sizeBytes: wasmBytes.byteLength,
        isBinary: true,
      },
    ]);

    const hugeBase64 = "A".repeat(Math.ceil(((MAX_SCRIPT_CONTENT_BYTES + 128) * 4) / 3));
    expect(() =>
      parseVersionModulesContent({
        scriptName: "edge",
        versionId: "ver-huge",
        modules: [
          {
            name: "index.js",
            content_type: "application/javascript+module",
            content_base64: hugeBase64,
          },
        ],
      }),
    ).toThrow(/exceeded .* byte limit/);
  });

  it("enforces connection Authorization precedence over caller headers in cfApiFetch and cfApiFetchRawBytes", async () => {
    const seenAuth: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenAuth.push(headers.get("Authorization") ?? "");
        return new Response(JSON.stringify({ success: true, result: { ok: true } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    await cfApiFetch(async () => "real-token", "GET", "/user", {
      headers: { authorization: "Bearer spoofed", Authorization: "Bearer spoofed-upper" },
    });
    await cfApiFetchRawBytes(
      async () => "real-raw-token",
      "GET",
      "/accounts/acct/workers/scripts/edge",
      {
        headers: { authorization: "Bearer spoofed" },
      },
    );

    expect(seenAuth).toEqual(["Bearer real-token", "Bearer real-raw-token"]);
  });

  it("returns null on HTTP 404 when allowNotFound is true in cfApiFetch with nullable return type", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Not Found", { status: 404 })),
    );
    const result = await cfApiFetch<{ id: string }>(
      async () => "tok",
      "GET",
      "/accounts/acct/workers/scripts/missing",
      { allowNotFound: true },
    );
    const typedCheck: { id: string } | null = result;
    expect(typedCheck).toBeNull();
  });

  it("treats HTTP 200 explicit envelope denial as ActionApplyError and uses non-retry guidance on 502 ActionOutcomeUnknownError", async () => {
    const putSecretSpec =
      CF_OPERATIONS["PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets"]
        .executionOutcome;
    if (!putSecretSpec) throw new Error("Expected putSecret executionOutcome");
    const denialErr = new CloudflareUpstreamError(
      "PUT",
      "/accounts/acct/workers/scripts/edge/secrets",
      classifyCloudflareUpstreamError({
        status: 200,
        method: "PUT",
        path: "/accounts/acct/workers/scripts/edge/secrets",
        body: { success: false, errors: [{ code: 9109, message: "Unauthorized" }] },
      }),
      { explicitEnvelopeFailure: true },
    );
    await expect(
      runCloudflareMutation(
        async () => {
          throw denialErr;
        },
        { outcomeSpec: putSecretSpec },
      ),
    ).rejects.toBeInstanceOf(ActionApplyError);

    const badGatewayErr = new CloudflareUpstreamError(
      "PUT",
      "/accounts/acct/workers/scripts/edge/secrets",
      classifyCloudflareUpstreamError({
        status: 502,
        method: "PUT",
        path: "/accounts/acct/workers/scripts/edge/secrets",
      }),
    );
    let caught: unknown;
    try {
      await runCloudflareMutation(
        async () => {
          throw badGatewayErr;
        },
        { outcomeSpec: putSecretSpec },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ActionOutcomeUnknownError);
    expect((caught as Error).message).toContain("Cloudflare may have applied the change");
    expect((caught as Error).message).not.toContain("Wait a moment and retry");
  });

  it("classifies probeCloudflareSubresourceAccess errors by classification.kind including HTTP 200 denials and 403 rate limits", async () => {
    const sub = "account/0123456789abcdef0123456789abcdef";
    // HTTP 200 explicit envelope permission denial -> deny (false)
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ success: false, errors: [{ code: 9109, message: "Unauthorized" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    expect(await probeCloudflareSubresourceAccess("tok", sub)).toBe(false);

    // HTTP 403 rate limit (code 971) -> indeterminate throw (not silent deny)
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              success: false,
              errors: [{ code: 971, message: "Rate limit exceeded" }],
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    await expect(probeCloudflareSubresourceAccess("tok", sub)).rejects.toThrow(/Indeterminate/);

    // HTTP 200 rate limit (code 971) -> indeterminate throw
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              success: false,
              errors: [{ code: 971, message: "Rate limit exceeded" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    await expect(probeCloudflareSubresourceAccess("tok", sub)).rejects.toThrow(/Indeterminate/);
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

  it("rejects unexpected non-JS content types (application/json, text/html, malformed multipart) in parseWorkerScriptContent without leaking body", async () => {
    const SECRET = "SECRET_UNEXPECTED_BODY_6611";
    const jsonBytes = new TextEncoder().encode(
      JSON.stringify({ success: false, errors: [{ code: 9109, message: SECRET }] }),
    );
    let jsonErr: unknown;
    try {
      await parseWorkerScriptContent("edge", "application/json", jsonBytes);
    } catch (err) {
      jsonErr = err;
    }
    expect(jsonErr).toBeInstanceOf(CloudflareUpstreamError);
    expect((jsonErr as CloudflareUpstreamError).explicitEnvelopeFailure).toBe(true);
    expect((jsonErr as CloudflareUpstreamError).classification.kind).toBe("missing_permission");
    expect((jsonErr as CloudflareUpstreamError).toAgentErrorMessage()).not.toContain(SECRET);

    const htmlBytes = new TextEncoder().encode(`<html><body>${SECRET}</body></html>`);
    let htmlErr: unknown;
    try {
      await parseWorkerScriptContent("edge", "text/html; charset=utf-8", htmlBytes);
    } catch (err) {
      htmlErr = err;
    }
    expect(htmlErr).toBeInstanceOf(CloudflareUpstreamError);
    expect((htmlErr as CloudflareUpstreamError).toAgentErrorMessage()).not.toContain(SECRET);

    const badMultipart = new TextEncoder().encode("not a valid multipart payload");
    await expect(
      parseWorkerScriptContent("edge", "multipart/form-data", badMultipart),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);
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
    await expect(
      cfApiFetchRawBytes(async () => "tok", "GET", "/accounts/acct/workers/scripts/edge", {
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
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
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

  it("keeps filename-less binary multipart parts out of source text and preserves exact raw byte lengths (#1397.2)", async () => {
    const boundary = "----cfboundary1397";
    const encoder = new TextEncoder();
    // 5 raw bytes including invalid UTF-8 sequences (0xff, 0xfe) that FormData/UTF-8 decoding would corrupt to 7+ bytes
    const rawWasmBytes = new Uint8Array([0x00, 0xff, 0xfe, 0x61, 0x73]);
    const jsBytes = encoder.encode("export default { fetch() { return new Response('ok'); } };");
    const chunks: Uint8Array[] = [
      encoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="index.js"\r\nContent-Type: application/javascript+module\r\n\r\n`,
      ),
      jsBytes,
      encoder.encode(
        `\r\n--${boundary}\r\nContent-Disposition: form-data; name="module.wasm"\r\nContent-Type: application/wasm\r\n\r\n`,
      ),
      rawWasmBytes,
      encoder.encode(
        `\r\n--${boundary}\r\nContent-Disposition: form-data; name="extra.wasm"\r\n\r\n`,
      ),
      rawWasmBytes,
      encoder.encode(`\r\n--${boundary}--\r\n`),
    ];
    const payload = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
    let offset = 0;
    for (const c of chunks) {
      payload.set(c, offset);
      offset += c.byteLength;
    }

    const parsed = await parseWorkerScriptContent(
      "wasm-worker",
      `multipart/form-data; boundary=${boundary}`,
      payload,
    );
    expect(parsed.format).toBe("multipart");
    expect(parsed.totalBytes).toBe(jsBytes.byteLength + rawWasmBytes.byteLength * 2);
    expect(parsed.modules).toEqual([
      {
        filename: "index.js",
        contentType: "application/javascript+module",
        sizeBytes: jsBytes.byteLength,
        content: "export default { fetch() { return new Response('ok'); } };",
        isBinary: false,
      },
      {
        filename: "module.wasm",
        contentType: "application/wasm",
        sizeBytes: 5,
        isBinary: true,
      },
      {
        filename: "extra.wasm",
        contentType: "application/wasm",
        sizeBytes: 5,
        isBinary: true,
      },
    ]);
    expect("content" in parsed.modules[1]!).toBe(false);
    expect("content" in parsed.modules[2]!).toBe(false);
  });

  it("denies Step 1 HTTP 401 code 10023 in probeCloudflareSubresourceAccess without forceRefresh and classifies code 10023 without a slice", async () => {
    const acct = "0123456789abcdef0123456789abcdef";
    const workerId = "11111111-2222-3333-4444-555555555555";
    const tokenCalls: Array<{ forceRefresh?: boolean }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 10023, message: "Forbidden" }],
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const granted = await probeCloudflareSubresourceAccess(
      async (opts) => {
        tokenCalls.push(opts ?? {});
        return "tok";
      },
      `account/${acct}/worker/${workerId}`,
    );
    expect(granted).toBe(false);
    expect(tokenCalls.length).toBe(1);
    expect(tokenCalls[0]?.forceRefresh).toBeFalsy();

    const noSlice = classifyCloudflareUpstreamError({
      status: 401,
      method: "GET",
      path: `/accounts/${acct}/workers/workers/${workerId}`,
      body: { success: false, errors: [{ code: 10023, message: "Forbidden" }] },
    });
    expect(noSlice.kind).toBe("missing_permission");
    expect(noSlice.confidence).toBe("exact-code");
    expect(noSlice.matchedCode).toBe(10023);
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
      await expect(cfApiFetchRawBytes(async () => "tok", "GET", badPath)).rejects.toThrow(
        /Cloudflare API path/,
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(PLATFORM_MAX_VERSION_MODULES_RESPONSE_BYTES).toBe(MAX_VERSION_MODULES_RESPONSE_BYTES);
  });

  it("verifies account result.id in observer probe, accepts HTTP 204 worker-content responses, and rejects invalid paths/ReadableStream as ActionApplyError (#1397.1, #1397.2, #1397.4, #1397.5)", async () => {
    const acct = "0123456789abcdef0123456789abcdef";
    const otherAcct = "fedcba9876543210fedcba9876543210";
    const workerId = "11111111-2222-3333-4444-555555555555";

    // 1397.1: Account probe verifies result.id matches target accountId
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ success: true, result: { id: otherAcct, name: "Other" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    expect(await probeCloudflareSubresourceAccess(async () => "tok", `account/${acct}`)).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ success: true, result: { id: acct, name: "Expected" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    expect(await probeCloudflareSubresourceAccess(async () => "tok", `account/${acct}`)).toBe(true);

    // 1397.2: HTTP 204 empty response from Download Worker Script succeeds without Content-Type
    const seenUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        seenUrls.push(url);
        if (url.endsWith(`/workers/workers/${workerId}`)) {
          return new Response(
            JSON.stringify({ success: true, result: { id: workerId, name: "assets-only" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/workers/scripts/assets-only")) {
          return new Response(null, { status: 204 });
        }
        return new Response("Unexpected", { status: 500 });
      }),
    );
    expect(
      await probeCloudflareSubresourceAccess(
        async () => "tok",
        `account/${acct}/worker-content/${workerId}`,
      ),
    ).toBe(true);
    expect(seenUrls.some((u) => u.includes("/versions/latest"))).toBe(false);

    // 1397.4: Invalid path inside runCloudflareMutation fails deterministically as ActionApplyError
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const putSecretSpec = CF_OPERATIONS["PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets"]?.executionOutcome;
    if (!putSecretSpec) throw new Error("Expected putSecret executionOutcome");
    await expect(
      runCloudflareMutation(
        () => cfApiFetch(async () => "tok", "PUT", "/accounts/../zones"),
        { outcomeSpec: putSecretSpec },
      ),
    ).rejects.toBeInstanceOf(ActionApplyError);
    expect(fetchMock).not.toHaveBeenCalled();

    // 1397.5: Direct ReadableStream body rejected as ActionApplyError; body factory invoked fresh per attempt
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":true}'));
        controller.close();
      },
    });
    await expect(
      runCloudflareMutation(
        () =>
          cfApiFetch(async () => "tok", "POST", `/accounts/${acct}/workers/scripts/edge/versions`, {
            body: stream as unknown as string,
          }),
        { outcomeSpec: putSecretSpec },
      ),
    ).rejects.toBeInstanceOf(ActionApplyError);

    let factoryCalls = 0;
    const seenBodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        seenBodies.push(String(init?.body ?? ""));
        if (seenBodies.length === 1) {
          return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Expired" }] }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ success: true, result: { ok: true } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const retried = await cfApiFetch<{ ok: boolean }>(
      async (opts) => (opts?.forceRefresh ? "fresh" : "stale"),
      "POST",
      `/accounts/${acct}/workers/scripts/edge/versions`,
      {
        body: () => `{"attempt":${++factoryCalls}}`,
      },
    );
    expect(retried.ok).toBe(true);
    expect(factoryCalls).toBe(2);
    expect(seenBodies).toEqual(['{"attempt":1}', '{"attempt":2}']);
  });

  it("bounds multipart header delimiter scanning to the current part (#1397.3)", async () => {
    const boundary = "cfbound-1397-3";
    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < 120; i++) {
      const header = `--${boundary}\r\nContent-Disposition: form-data; name="m${i}.js"; filename="m${i}.js"\r\nContent-Type: application/javascript+module\r\n\r\n`;
      const body = `export const n${i} = ${i};\nexport const pad${i} = "${"a".repeat(256)}";\r\n`;
      chunks.push(encoder.encode(header + body));
    }
    chunks.push(encoder.encode(`--${boundary}--\r\n`));
    const total = chunks.reduce((s, c) => s + c.byteLength, 0);
    const payload = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      payload.set(c, offset);
      offset += c.byteLength;
    }
    const parsed = await parseWorkerScriptContent(
      "edge",
      `multipart/form-data; boundary=${boundary}`,
      payload,
    );
    expect(parsed.format).toBe("multipart");
    expect(parsed.modules.length).toBe(120);
    expect(parsed.modules[0]?.filename).toBe("m0.js");
    expect(parsed.modules[119]?.filename).toBe("m119.js");
  });
});
