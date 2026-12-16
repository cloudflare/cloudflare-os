import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { GLOBAL_SUBRESOURCE_ID } from "@gadgets/gatekeeper-kit/subresource-ids";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cfApiFetch,
  cfApiFetchRawBytes,
  classifyCloudflarePreDispatchError,
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchAbortError,
  CloudflareResponseBodyReadError,
  MAX_SCRIPT_CONTENT_BYTES,
  MAX_VERSION_MODULES_RESPONSE_BYTES as PLATFORM_MAX_VERSION_MODULES_RESPONSE_BYTES,
  parseVersionModulesContent,
  parseWorkerScriptContent,
  probeCloudflareSubresourceAccess,
  runCloudflareMutation,
  uint8ArrayToBase64,
} from "../src/platform-api.js";
import {
  createCloudflareClient,
  MAX_VERSION_MODULES_RESPONSE_BYTES,
} from "../src/cloudflare-client.js";
import { CF_OPERATIONS, CF_SLICES } from "../src/metadata/generated/cf-catalog.js";
import {
  classifyCloudflareUpstreamError,
  CloudflareUpstreamError,
} from "../src/metadata/remediation.js";
const TEST_ACCT = "0123456789abcdef0123456789abcdef";
const TEST_WORKER_ID = "11111111-2222-3333-4444-555555555555";
const TEST_CONTENT_SUB = `account/${TEST_ACCT}/worker-content/${TEST_WORKER_ID}`;

function cfOkJson<T>(result: T): Response {
  return Response.json({ success: true, errors: [], messages: [], result });
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function mockWorkerContentProbe(
  versionResp: () => Response,
  opts: { workerId?: string; scriptName?: string; seenUrls?: string[] } = {},
): void {
  const workerId = opts.workerId ?? TEST_WORKER_ID;
  const scriptName = opts.scriptName ?? "billing-worker";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      opts.seenUrls?.push(url);
      if (url.endsWith(`/workers/workers/${workerId}`)) {
        return cfOkJson({ id: workerId, name: scriptName });
      }
      if (url.endsWith(`/workers/workers/${workerId}/versions/latest`)) {
        return versionResp();
      }
      return new Response("Unexpected", { status: 500 });
    }),
  );
}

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

  it("fails closed on 5xx/transport errors in probeCloudflareSubresourceAccess and denies 403/404", async () => {
    const workerId = "11111111-2222-3333-4444-555555555555";
    const sub = `account/0123456789abcdef0123456789abcdef/worker/${workerId}`;
    const seenUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        seenUrls.push(input instanceof Request ? input.url : String(input));
        return cfOkJson({ id: workerId, name: "billing-worker" });
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", sub)).toBe(true);
    expect(seenUrls).toEqual([
      `https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/workers/workers/${workerId}`,
    ]);

    // Mismatched immutable Worker ID (e.g. a mutable script name or replaced Worker) -> deny
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        cfOkJson({ id: "99999999-2222-3333-4444-555555555555", name: "billing-worker" }),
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

  it("verifies content-read permission for worker-content subresources via immutable Worker ID check + latest version detail without fetching modules", async () => {
    const expectedUrls = [
      `https://api.cloudflare.com/client/v4/accounts/${TEST_ACCT}/workers/workers/${TEST_WORKER_ID}`,
      `https://api.cloudflare.com/client/v4/accounts/${TEST_ACCT}/workers/workers/${TEST_WORKER_ID}/versions/latest`,
    ];

    // 1. Metadata-only OAuth grant: Worker lookup succeeds, latest version detail returns 403 -> deny
    const seenUrls1: string[] = [];
    mockWorkerContentProbe(
      () => Response.json({ success: false, errors: [{ code: 10000, message: "Forbidden" }] }, { status: 403 }),
      { seenUrls: seenUrls1 },
    );
    expect(await probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB)).toBe(false);
    expect(seenUrls1).toEqual(expectedUrls);

    // 2. Content-read grant: immutable latest version detail without modules allows assets-only versions
    const seenUrls2: string[] = [];
    mockWorkerContentProbe(
      () => cfOkJson({ id: "00000001-0001-4000-8000-000000000001" }),
      { seenUrls: seenUrls2 },
    );
    expect(await probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB)).toBe(true);
    expect(seenUrls2).toEqual(expectedUrls);
    expect(seenUrls2.some((u) => u.includes("/workers/scripts/") || u.includes("include=modules"))).toBe(false);

    // 3. 0-version Worker: Worker lookup succeeds, latest version returns 404/10007 -> deny
    mockWorkerContentProbe(
      () => Response.json({ success: false, errors: [{ code: 10007, message: "Not found" }] }, { status: 404 }),
      { scriptName: "zero-ver" },
    );
    expect(await probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB)).toBe(false);

    // 4. Missing/empty version id in 200 payload -> fail closed (indeterminate)
    for (const badVersion of [{ id: "" }, {}]) {
      mockWorkerContentProbe(() => cfOkJson(badVersion));
      await expect(probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB)).rejects.toThrow(
        /Indeterminate/,
      );
    }

    // 5. Confirmed 403/401 code 10023 denies without force-refresh; unmapped HTTP 401 code 10000 refreshes once then stays indeterminate
    const tokenCalls403: Array<{ forceRefresh?: boolean } | undefined> = [];
    mockWorkerContentProbe(() =>
      Response.json({ success: false, errors: [{ code: 10023, message: "Not authorized" }] }, { status: 403 }),
    );
    expect(
      await probeCloudflareSubresourceAccess(
        async (opts) => {
          tokenCalls403.push(opts);
          return "tok";
        },
        TEST_CONTENT_SUB,
        { getGrantGeneration: () => 1 },
      ),
    ).toBe(false);
    expect(tokenCalls403.every((c) => !c?.forceRefresh)).toBe(true);

    const tokenCalls401Exact: Array<{ forceRefresh?: boolean } | undefined> = [];
    mockWorkerContentProbe(() =>
      Response.json({ success: false, errors: [{ code: 10023, message: "Not authorized" }] }, { status: 401 }),
    );
    expect(
      await probeCloudflareSubresourceAccess(
        async (opts) => {
          tokenCalls401Exact.push(opts);
          return "tok";
        },
        TEST_CONTENT_SUB,
        { getGrantGeneration: () => 1 },
      ),
    ).toBe(false);
    expect(tokenCalls401Exact.every((c) => !c?.forceRefresh)).toBe(true);

    const tokenCalls401: Array<{ forceRefresh?: boolean } | undefined> = [];
    let token401 = "tok";
    mockWorkerContentProbe(() =>
      Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 401 }),
    );
    await expect(
      probeCloudflareSubresourceAccess(
        async (opts) => {
          tokenCalls401.push(opts);
          if (opts?.forceRefresh) {
            token401 = "fresh-tok";
          }
          return token401;
        },
        TEST_CONTENT_SUB,
        { getGrantGeneration: () => 1 },
      ),
    ).rejects.toThrow(/Indeterminate/);
    expect(tokenCalls401.some((c) => c?.forceRefresh === true)).toBe(true);

    // 6. Unexpected 200 text/html on latest version endpoint -> fail closed (throw indeterminate)
    mockWorkerContentProbe(
      () => new Response("<html>proxy error</html>", { status: 200, headers: { "content-type": "text/html" } }),
    );
    await expect(probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB)).rejects.toThrow(
      /Indeterminate/,
    );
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
        return cfOkJson({ id: workerId, name: "billing-worker" });
      }),
    );
    let storedToken = "expired-tok";
    expect(
      await probeCloudflareSubresourceAccess(
        async (opts) => {
          if (opts?.forceRefresh) {
            storedToken = "fresh-tok";
          }
          return storedToken;
        },
        sub,
        { getGrantGeneration: () => 1 },
      ),
    ).toBe(true);
    expect(seenAuth).toEqual(["Bearer expired-tok", "Bearer fresh-tok"]);

    // Grant died on refresh -> clears stored token and returns null -> treated as denied (false), not thrown
    let dyingToken: string | null = "expired-tok";
    expect(
      await probeCloudflareSubresourceAccess(
        async (opts) => {
          if (opts?.forceRefresh) {
            dyingToken = null;
            return null;
          }
          return dyingToken;
        },
        sub,
        { getGrantGeneration: () => 1 },
      ),
    ).toBe(false);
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
      null,
      new Uint8Array(0),
      204,
    );
    expect(emptyParsed).toEqual({
      scriptName: "empty-worker",
      format: "empty",
      totalBytes: 0,
      modules: [],
    });

    // A 0-byte 200 response (e.g. bodyless application/json or truncated upstream) must fail closed
    await expect(
      parseWorkerScriptContent("empty-worker", "application/json", new Uint8Array(0), 200),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    await expect(
      parseWorkerScriptContent("empty-worker", "application/javascript", new Uint8Array(0), 200),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);
  });

  it("cfApiFetchRawBytes returns null on structured Cloudflare 404 when allowNotFound is true", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          Response.json(
            { success: false, errors: [{ code: 10007, message: "script not found" }] },
            { status: 404 },
          ),
      ),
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

  it("keeps filename-less binary multipart parts out of source text and preserves exact raw byte lengths", async () => {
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

  it("denies Step 1 HTTP 403/401 code 10023 without forceRefresh, classifies 403/401 10023 without a slice, and keeps unmapped 401/10000 indeterminate", async () => {
    const acct = "0123456789abcdef0123456789abcdef";
    const workerId = "11111111-2222-3333-4444-555555555555";
    const tokenCalls403: Array<{ forceRefresh?: boolean }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 10023, message: "Forbidden" }],
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const granted = await probeCloudflareSubresourceAccess(
      async (opts) => {
        tokenCalls403.push(opts ?? {});
        return "tok";
      },
      `account/${acct}/worker/${workerId}`,
      { getGrantGeneration: () => 1 },
    );
    expect(granted).toBe(false);
    expect(tokenCalls403.every((c) => !c.forceRefresh)).toBe(true);

    const noSlice403 = classifyCloudflareUpstreamError({
      status: 403,
      method: "GET",
      path: `/accounts/${acct}/workers/workers/${workerId}`,
      body: { success: false, errors: [{ code: 10023, message: "Forbidden" }] },
    });
    expect(noSlice403.kind).toBe("missing_permission");
    expect(noSlice403.confidence).toBe("exact-code");
    expect(noSlice403.matchedCode).toBe(10023);

    const noSlice401Exact = classifyCloudflareUpstreamError({
      status: 401,
      method: "GET",
      path: `/accounts/${acct}/workers/workers/${workerId}`,
      body: { success: false, errors: [{ code: 10023, message: "Not authorized" }] },
    });
    expect(noSlice401Exact.kind).toBe("missing_permission");
    expect(noSlice401Exact.confidence).toBe("exact-code");
    expect(noSlice401Exact.observerIndeterminate).toBe(false);
    expect(noSlice401Exact.matchedCode).toBe(10023);

    const noSlice401Auth = classifyCloudflareUpstreamError({
      status: 401,
      method: "GET",
      path: `/accounts/${acct}/workers/workers/${workerId}`,
      body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
    });
    expect(noSlice401Auth.kind).toBe("authentication_failed");
    expect(noSlice401Auth.observerIndeterminate).toBe(true);
    expect(noSlice401Auth.codes).toEqual([10000]);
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

  it("pins the access token across probe steps and discards verdicts when the token rotates mid-probe", async () => {
    const acct = TEST_ACCT;
    const workerId = TEST_WORKER_ID;
    const contentSub = `account/${acct}/worker-content/${workerId}`;

    // 1. Normal background OAuth refresh narrows scopes while the probe is in flight (same grantGeneration).
    // The pre-rotation verdict under `tok-old` must be discarded and re-checked under `tok-narrow`.
    let activeToken = "tok-old";
    const seenByToken: Array<{ auth: string; url: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const auth = req.headers.get("authorization") ?? "";
        seenByToken.push({ auth, url: req.url });
        if (auth === "Bearer tok-old") {
          if (req.url.endsWith(`/workers/workers/${workerId}`)) {
            return cfOkJson({ id: workerId, name: "billing-worker" });
          }
          if (req.url.endsWith(`/workers/workers/${workerId}/versions/latest`)) {
            // Simulate concurrent refresh rotating token while Step 2 is in flight.
            activeToken = "tok-narrow";
            return cfOkJson({ id: "ver-1" });
          }
        }
        if (auth === "Bearer tok-narrow") {
          return Response.json(
            { success: false, errors: [{ code: 10000, message: "Forbidden" }] },
            { status: 403 },
          );
        }
        return new Response("Unexpected", { status: 500 });
      }),
    );

    expect(
      await probeCloudflareSubresourceAccess(async () => activeToken, contentSub, {
        getGrantGeneration: () => 1,
      }),
    ).toBe(false);
    expect(seenByToken.some((e) => e.auth === "Bearer tok-narrow")).toBe(true);

    // 2. Step 2 hits 401 -> forwards staleToken to getter and restarts whole probe from Step 1.
    let token2 = "tok-v1";
    const refreshCalls: Array<{ forceRefresh?: boolean; staleToken?: string }> = [];
    const stepLog: Array<{ auth: string; step: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const auth = req.headers.get("authorization") ?? "";
        const isStep2 = req.url.endsWith(`/workers/workers/${workerId}/versions/latest`);
        stepLog.push({ auth, step: isStep2 ? "step2" : "step1" });
        if (!isStep2) {
          return cfOkJson({ id: workerId, name: "billing-worker" });
        }
        if (auth === "Bearer tok-v1") {
          return Response.json(
            { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
            { status: 401 },
          );
        }
        return cfOkJson({ id: "ver-1" });
      }),
    );

    expect(
      await probeCloudflareSubresourceAccess(
        async (opts) => {
          if (opts?.forceRefresh) {
            refreshCalls.push(opts);
            token2 = "tok-v2";
          }
          return token2;
        },
        contentSub,
        { getGrantGeneration: () => 1 },
      ),
    ).toBe(true);
    expect(refreshCalls).toEqual([{ forceRefresh: true, staleToken: "tok-v1" }]);
    expect(stepLog).toEqual([
      { auth: "Bearer tok-v1", step: "step1" },
      { auth: "Bearer tok-v1", step: "step2" },
      { auth: "Bearer tok-v2", step: "step1" },
      { auth: "Bearer tok-v2", step: "step2" },
    ]);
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

      tokenCalls.length = 0;
      fetchMock.mockClear();

      await expect(
        cfApiFetchRawBytes(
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

  it("treats HTTP 404 routing failures 7000/7003 as indeterminate observer errors while denying 404/10007 (1397-P10-1)", async () => {
    const acct = "0123456789abcdef0123456789abcdef";
    const workerId = "11111111-2222-3333-4444-555555555555";
    const contentSub = `account/${acct}/worker-content/${workerId}`;

    for (const routingCode of [7000, 7003]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.endsWith(`/workers/workers/${workerId}`)) {
            return cfOkJson({ id: workerId, name: "billing-worker" });
          }
          if (url.endsWith(`/workers/workers/${workerId}/versions/latest`)) {
            return Response.json(
              { success: false, errors: [{ code: routingCode, message: "No route for the URI" }] },
              { status: 404 },
            );
          }
          return new Response("Unexpected", { status: 500 });
        }),
      );
      await expect(probeCloudflareSubresourceAccess("tok", contentSub)).rejects.toThrow(
        /Indeterminate Cloudflare observer probe error/,
      );
    }

    // Definitive 404/10007 version-not-found remains a denial (returns false).
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${workerId}`)) {
          return cfOkJson({ id: workerId, name: "billing-worker" });
        }
        if (url.endsWith(`/workers/workers/${workerId}/versions/latest`)) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "Script not found" }] },
            { status: 404 },
          );
        }
        return new Response("Unexpected", { status: 500 });
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", contentSub)).toBe(false);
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

  it("treats Cloudflare cf-mitigated challenge responses as indeterminate in observer probes (1397-P21-2)", async () => {
    const acct = "0123456789abcdef0123456789abcdef";
    const workerId = "11111111-2222-4333-8444-555555555555";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith(`/workers/workers/${workerId}`)) {
          return new Response("<html>challenge</html>", {
            status: 403,
            headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
          });
        }
        return Response.json({ success: true, result: {} });
      }),
    );

    // Must throw indeterminate error (NOT return false as a definitive permission denial).
    await expect(
      probeCloudflareSubresourceAccess("tok", `account/${acct}/worker/${workerId}`, {
        getGrantGeneration: () => 1,
      }),
    ).rejects.toThrow(/Indeterminate Cloudflare observer probe error/);

    // Also test cf-mitigated: challenge on the second worker-content probe request.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith(`/workers/workers/${workerId}`)) {
          return cfOkJson({ id: workerId, name: "edge" });
        }
        if (url.endsWith(`/workers/workers/${workerId}/versions/latest`)) {
          return new Response("<html>challenge</html>", {
            status: 403,
            headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
          });
        }
        return cfOkJson({});
      }),
    );

    await expect(
      probeCloudflareSubresourceAccess("tok", `account/${acct}/worker-content/${workerId}`, {
        getGrantGeneration: () => 1,
      }),
    ).rejects.toThrow(/Indeterminate Cloudflare observer probe error/);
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

  it("preserves bare LF delimiter-like bytes inside CRLF-framed multipart binary modules", async () => {
    const boundary = "cfboundary-lf";
    const enc = new TextEncoder();
    const binaryWithBareLfClose = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d,
      ...enc.encode(`\n--${boundary}--\n`),
      0x01, 0x02, 0x03,
    ]);
    const chunks = [
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="mod.wasm"\r\nContent-Type: application/wasm\r\n\r\n`,
      ),
      binaryWithBareLfClose,
      enc.encode(`\r\n--${boundary}--\r\n`),
    ];
    const payload = concatBytes(chunks);
    const parsed = await parseWorkerScriptContent("binary-worker", `multipart/form-data; boundary=${boundary}`, payload);
    expect(parsed.format).toBe("multipart");
    expect(parsed.modules).toEqual([{ filename: "mod.wasm", contentType: "application/wasm", sizeBytes: binaryWithBareLfClose.byteLength, isBinary: true }]);
  });

  it("uses part filename extension as fallback type hint when part name is extensionless and Content-Type is omitted", async () => {
    const boundary = "cfboundary-hint";
    const enc = new TextEncoder();
    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const payload = concatBytes([
      enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="helper"; filename="helper.wasm"\r\n\r\n`),
      wasmBytes,
      enc.encode(`\r\n--${boundary}--\r\n`),
    ]);
    const parsed = await parseWorkerScriptContent("hint-worker", `multipart/form-data; boundary=${boundary}`, payload);
    expect(parsed.modules).toEqual([{ filename: "helper", contentType: "application/wasm", sizeBytes: wasmBytes.byteLength, isBinary: true }]);
  });

  it("parses MIME boundary with quote awareness and enforces RFC 2046 boundary length and syntax", async () => {
    const enc = new TextEncoder();
    const makeBody = (b: string) => enc.encode(`--${b}\r\nContent-Disposition: form-data; name="index.js"\r\nContent-Type: application/javascript+module\r\n\r\nexport default {};\r\n--${b}--\r\n`);
    const realBoundary = "real bound 1";
    const parsed = await parseWorkerScriptContent("quoted-worker", `multipart/form-data; note="boundary=fake"; boundary="${realBoundary}"`, makeBody(realBoundary));
    expect(parsed.modules).toHaveLength(1);
    expect(parsed.modules[0]?.filename).toBe("index.js");

    const tooLong = "a".repeat(71);
    for (const [ct, b] of [
      [`multipart/form-data; boundary=${tooLong}`, tooLong], // 71-char exceeds RFC 2046 max 70
      ['multipart/form-data; boundary="abc "', "abc "], // trailing space per RFC 2046 s5.1.1
      ["multipart/form-data; boundary=a; boundary=b", "a"], // duplicate boundary param
    ] as const) {
      await expect(parseWorkerScriptContent("bad-worker", ct, makeBody(b))).rejects.toBeInstanceOf(CloudflareUpstreamError);
    }
  });

  it("requires Content-Disposition: form-data with non-empty name and rejects trailing garbage on closing boundary", async () => {
    const enc = new TextEncoder();
    const b = "cfbound";
    for (const badBody of [
      `--${b}\r\nContent-Disposition: attachment; name="index.js"\r\n\r\nexport default {};\r\n--${b}--\r\n`,
      `--${b}\r\nContent-Disposition: form-data; filename="index.js"\r\n\r\nexport default {};\r\n--${b}--\r\n`,
      `--${b}\r\nContent-Disposition: form-data; name="index.js"\r\n\r\nexport default {};\r\n--${b}-- unexpected suffix\r\n`,
    ]) {
      await expect(parseWorkerScriptContent("w", `multipart/form-data; boundary=${b}`, enc.encode(badBody))).rejects.toBeInstanceOf(CloudflareUpstreamError);
    }

    // Closing delimiter with trailing SP/HTAB before CRLF and folded part headers -> accepted
    const validClosePayload = enc.encode(
      `--${b}\r\nContent-Disposition: form-data;\r\n name="index.js";\r\n\tfilename="index.js"\r\nContent-Type: application/javascript+module;\r\n charset=utf-8\r\n\r\nexport default {};\r\n--${b}-- \t\r\n`,
    );
    const parsed = await parseWorkerScriptContent("w", `multipart/form-data; boundary=${b}`, validClosePayload);
    expect(parsed.modules).toHaveLength(1);
    expect(parsed.modules[0]?.filename).toBe("index.js");

    // Quoted-pair unescaping + unterminated/trailing-garbage rejection in Content-Disposition
    const escapedPayload = enc.encode(
      `--${b}\r\nContent-Disposition: form-data; name="a\\"b.js"\r\nContent-Type: application/javascript+module\r\n\r\nexport default {};\r\n--${b}--\r\n`,
    );
    const escaped = await parseWorkerScriptContent("w", `multipart/form-data; boundary=${b}`, escapedPayload);
    expect(escaped.modules[0]?.filename).toBe('a"b.js');
    await expect(
      parseWorkerScriptContent("w", `multipart/form-data; boundary=${b}`, enc.encode(`--${b}\r\nContent-Disposition: form-data; name="index.js\r\n\r\nexport default {};\r\n--${b}--\r\n`)),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);
    await expect(
      parseWorkerScriptContent("w", `multipart/form-data; boundary=${b}`, enc.encode(`--${b}\r\nContent-Disposition: form-data; name="index.js"junk\r\n\r\nexport default {};\r\n--${b}--\r\n`)),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);

    // Untyped .bin multipart part stays binary, while single-file JS stays text despite .bin in binaryExtensions
    const binPart = enc.encode(`--${b}\r\nContent-Disposition: form-data; name="data.bin"\r\n\r\nhello-utf8\r\n--${b}--\r\n`);
    const parsedBin = await parseWorkerScriptContent("w", `multipart/form-data; boundary=${b}`, binPart);
    expect(parsedBin.modules[0]).toMatchObject({ filename: "data.bin", isBinary: true, contentType: "application/octet-stream" });
    const parsedJs = await parseWorkerScriptContent("w", "application/javascript", enc.encode("export default 1;"));
    expect(parsedJs.modules[0]).toMatchObject({ filename: "w.js", isBinary: false, content: "export default 1;" });

    // parseVersionModulesContent rejects non-array modules and malformed module entries
    expect(() => parseVersionModulesContent({ scriptName: "w", versionId: "v1", modules: {} as unknown as [] })).toThrow(/malformed/);
    expect(() => parseVersionModulesContent({ scriptName: "w", versionId: "v1", modules: [{ name: "index.js", content_base64: 12345 } as unknown as { name: string; content_base64: string }] })).toThrow(/malformed/);
    expect(() => parseVersionModulesContent({ scriptName: "w", versionId: "v1", modules: [{ name: "index.js" } as unknown as { name: string; content_base64: string }] })).toThrow(/malformed/);
  });

  it("verifies worker-version and worker-legacy-version subresource probes and rejects name-swap races", async () => {
    const versionId = "00000001-0001-4000-8000-000000000001";
    const versionSub = `account/${TEST_ACCT}/worker/${TEST_WORKER_ID}/version/${versionId}`;
    const legacyVersionSub = `account/${TEST_ACCT}/worker/${TEST_WORKER_ID}/legacy-version/${versionId}`;

    // 1. Modern worker-version probe checks GET /workers/workers/{worker_id}/versions/{version_id} without include=modules.
    const seenModernUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        seenModernUrls.push(url);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}/versions/${versionId}`)) {
          return cfOkJson({ id: versionId, number: 1 });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", versionSub)).toBe(true);
    expect(seenModernUrls.some((u) => u.includes("include=modules"))).toBe(false);

    // 2. Modern worker-version probe returns false when modern version detail denies permission (403).
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        return Response.json(
          { success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] },
          { status: 403 },
        );
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", versionSub)).toBe(false);

    // 3. Legacy worker-legacy-version probe re-checks immutable Worker identity + name after legacy read.
    let workerGets = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          workerGets++;
          return cfOkJson({ id: TEST_WORKER_ID, name: workerGets === 1 ? "billing-worker" : "renamed-worker" });
        }
        if (url.endsWith(`/workers/scripts/billing-worker/versions/${versionId}`)) {
          return cfOkJson({ id: versionId, number: 1 });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", legacyVersionSub)).toBe(false);

    // 4. Legacy worker-legacy-version probe succeeds when identity + name stay pinned before and after.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        if (url.endsWith(`/workers/scripts/billing-worker/versions/${versionId}`)) {
          return cfOkJson({ id: versionId, number: 1 });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", legacyVersionSub)).toBe(true);

    // 5-6. worker-version-content probes exact UUID without include=modules; worker-legacy-content probes raw script + rename check.
    const versionContentSub = `account/${TEST_ACCT}/worker-content/${TEST_WORKER_ID}/version/${versionId}`;
    const legacyContentSub = `account/${TEST_ACCT}/worker-legacy-content/${TEST_WORKER_ID}`;
    const seenUrls: string[] = [];
    const jsResp = () => new Response('addEventListener("fetch", () => {});', { status: 200, headers: { "content-type": "application/javascript" } });
    const stubProbe = (handler: (url: string) => Response) =>
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => handler(input instanceof Request ? input.url : String(input))));
    stubProbe((url) => {
      seenUrls.push(url);
      if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
      if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}/versions/${versionId}`)) return cfOkJson({ id: versionId, number: 1 });
      if (url.endsWith("/workers/scripts/billing-worker")) return jsResp();
      throw new Error(`Unexpected URL ${url}`);
    });
    expect(await probeCloudflareSubresourceAccess("tok", versionContentSub)).toBe(true);
    expect(seenUrls.some((u) => u.includes("include=modules"))).toBe(false);
    expect(await probeCloudflareSubresourceAccess("tok", legacyContentSub)).toBe(true);

    stubProbe((url) =>
      url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)
        ? cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" })
        : Response.json({ success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] }, { status: 403 }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", legacyContentSub)).toBe(false);

    let legacyGets = 0;
    stubProbe((url) => {
      if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) return cfOkJson({ id: TEST_WORKER_ID, name: ++legacyGets === 1 ? "billing-worker" : "renamed-worker" });
      if (url.endsWith("/workers/scripts/billing-worker")) return jsResp();
      throw new Error(`Unexpected URL ${url}`);
    });

    expect(await probeCloudflareSubresourceAccess("tok", legacyContentSub)).toBe(false);

    // Malformed legacy raw script response fails closed as indeterminate instead of allowing or leaking unhandled rejection
    stubProbe((url) =>
      url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)
        ? cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" })
        : new Response("not-multipart", { status: 200, headers: { "content-type": "text/html" } }),
    );
    await expect(probeCloudflareSubresourceAccess("tok", legacyContentSub)).rejects.toThrow(/Indeterminate Cloudflare observer probe error/);
  });
});


