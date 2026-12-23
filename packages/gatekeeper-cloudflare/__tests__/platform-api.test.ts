import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { GLOBAL_SUBRESOURCE_ID } from "@gadgets/gatekeeper-kit/subresource-ids";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildWorkerVersionUploadBody,
  cfApiFetch,
  cfApiFetchRawBytes,
  classifyCloudflarePreDispatchError,
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchAbortError,
  CloudflareResponseBodyReadError,
  CloudflareTransportError,
  hasWorkerContentReadOAuthScope,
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
  CloudflareUpstreamError,
  classifyCloudflareUpstreamError,
  isStructuredCloudflareErrorEnvelope,
} from "../src/metadata/remediation.js";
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

const TEST_ACCT = ACCT;
const TEST_WORKER_ID = "11111111-2222-3333-4444-555555555555";
const TEST_CONTENT_SUB = `account/${TEST_ACCT}/worker-content/${TEST_WORKER_ID}`;
const CONTENT_READ_SCOPES = ["workers-scripts.content_read"] as const;

const makeValidUploadBody = () =>
  buildWorkerVersionUploadBody({
    metadata: { main_module: "index.js" },
    modules: [
      {
        filename: "index.js",
        contentType: "application/javascript+module",
        bytes: "export default { fetch() { return new Response('ok'); } };",
      },
    ],
  });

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
      if (url.endsWith(`/workers/workers/${workerId}/versions/latest?include=modules`)) {
        return versionResp();
      }
      return new Response("Unexpected", { status: 500 });
    }),
  );
}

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
        seenFormMetadata =
          typeof meta === "string" ? meta : meta instanceof Blob ? await meta.text() : null;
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

    const res = await cfApiFetch(async () => "tok", "POST", VERSIONS_PATH, {
      body: makeValidUploadBody(),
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
        body: makeValidUploadBody(),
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

  it("verifies content-read permission for worker-content subresources via immutable Worker ID check + latest version modules probe", async () => {
    const expectedUrls = [
      `https://api.cloudflare.com/client/v4/accounts/${TEST_ACCT}/workers/workers/${TEST_WORKER_ID}`,
      `https://api.cloudflare.com/client/v4/accounts/${TEST_ACCT}/workers/workers/${TEST_WORKER_ID}/versions/latest?include=modules`,
    ];

    // 0. Metadata-only or omitted OAuth scopes fail closed for worker-content without calling upstream
    const fetchMockNoScope = vi.fn();
    vi.stubGlobal("fetch", fetchMockNoScope);
    expect(await probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB)).toBe(false);
    expect(
      await probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB, {
        grantedScopes: ["workers-scripts.metadata_read", "workers-tail.read"],
      }),
    ).toBe(false);
    expect(fetchMockNoScope).not.toHaveBeenCalled();

    // 1. Upstream 403 on latest version with include=modules -> deny even if metadata-only (without include=modules) returns 200
    const seenUrls1: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        seenUrls1.push(url);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        const parsed = new URL(url);
        if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}/versions/latest`)) {
          if (parsed.searchParams.get("include") === "modules") {
            return Response.json({ success: false, errors: [{ code: 10023, message: "Forbidden" }] }, { status: 403 });
          }
          return cfOkJson({ id: "00000001-0001-4000-8000-000000000001" });
        }
        return new Response("Unexpected", { status: 500 });
      }),
    );
    expect(
      await probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB, {
        grantedScopes: CONTENT_READ_SCOPES,
      }),
    ).toBe(false);
    expect(seenUrls1).toEqual(expectedUrls);

    // 2. Content-read grant: immutable latest version modules probe accepts large (>1 MiB) module payloads
    const seenUrls2: string[] = [];
    const largeModule = "a".repeat(1_200_000);
    mockWorkerContentProbe(
      () => cfOkJson({ id: "00000001-0001-4000-8000-000000000001", modules: [{ name: "index.js", content_base64: largeModule }] }),
      { seenUrls: seenUrls2 },
    );
    expect(
      await probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB, {
        grantedScopes: CONTENT_READ_SCOPES,
      }),
    ).toBe(true);
    expect(seenUrls2).toEqual(expectedUrls);
    expect(seenUrls2.some((u) => u.includes("/workers/scripts/"))).toBe(false);

    // 3. 0-version Worker: Worker lookup succeeds, latest version returns 404/10007 -> deny
    mockWorkerContentProbe(
      () => Response.json({ success: false, errors: [{ code: 10007, message: "Not found" }] }, { status: 404 }),
      { scriptName: "zero-ver" },
    );
    expect(
      await probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB, {
        grantedScopes: CONTENT_READ_SCOPES,
      }),
    ).toBe(false);

    // 4. Missing/empty version id in 200 payload -> fail closed (indeterminate)
    for (const badVersion of [{ id: "" }, {}]) {
      mockWorkerContentProbe(() => cfOkJson(badVersion));
      await expect(
        probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB, {
          grantedScopes: CONTENT_READ_SCOPES,
        }),
      ).rejects.toThrow(/Indeterminate/);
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
        { getGrantGeneration: () => 1, getGrantedScopes: () => CONTENT_READ_SCOPES },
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
        { getGrantGeneration: () => 1, getGrantedScopes: () => CONTENT_READ_SCOPES },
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
        { getGrantGeneration: () => 1, getGrantedScopes: () => CONTENT_READ_SCOPES },
      ),
    ).rejects.toThrow(/Indeterminate/);
    expect(tokenCalls401.some((c) => c?.forceRefresh === true)).toBe(true);

    // 6. Unexpected 200 text/html on latest version endpoint -> fail closed (throw indeterminate)
    mockWorkerContentProbe(
      () => new Response("<html>proxy error</html>", { status: 200, headers: { "content-type": "text/html" } }),
    );
    await expect(
      probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB, {
        grantedScopes: CONTENT_READ_SCOPES,
      }),
    ).rejects.toThrow(/Indeterminate/);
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
            body: makeValidUploadBody(),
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
        await cfApiFetch(async () => "tok", "POST", VERSIONS_PATH, {
          body: makeValidUploadBody(),
        });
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
            { body: makeValidUploadBody() },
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
    expect(caught).toBeInstanceOf(CloudflareResponseBodyReadError);
    const readErr = caught as CloudflareResponseBodyReadError;
    expect(readErr.status).toBe(200);
    expect(readErr.method).toBe("GET");
    expect(readErr.path).toBe("/accounts/{account_id}/workers/scripts/{script_name}");
    expect(readErr.message).toContain("body_too_large");
    expect(readErr.message).not.toContain(SECRET);
    expect(readErr.message).not.toContain("0123456789abcdef0123456789abcdef");
    expect(readErr.cause).toBeUndefined();
  });

  it("cfApiFetchRawBytes sanitizes interrupted raw response streams into CloudflareResponseBodyReadError", async () => {
    const rawSecretError = "RAW_STREAM_DIAGNOSTIC_SECRET_8822";
    const brokenStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error(rawSecretError));
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(brokenStream, {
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
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CloudflareResponseBodyReadError);
    const readErr = caught as CloudflareResponseBodyReadError;
    expect(readErr.status).toBe(200);
    expect(readErr.method).toBe("GET");
    expect(readErr.path).toBe("/accounts/{account_id}/workers/scripts/{script_name}");
    expect(readErr.message).toContain("body_read_error");
    expect(readErr.message).not.toContain(rawSecretError);
    expect(readErr.message).not.toContain("0123456789abcdef0123456789abcdef");
    expect(readErr.cause).toBeUndefined();
  });

  it("keeps strict UTF-8 XML modules readable for both untyped .xml multipart parts and explicit application/xml version modules", async () => {
    const boundary = "----xmlBoundary";
    const body = new TextEncoder().encode(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="settings.xml"\r\n\r\n` +
        `<settings enabled="true"/>\r\n` +
        `--${boundary}--\r\n`,
    );
    const multipart = await parseWorkerScriptContent(
      "edge",
      `multipart/form-data; boundary=${boundary}`,
      body,
    );
    expect(multipart.modules).toEqual([
      {
        filename: "settings.xml",
        contentType: "application/xml",
        sizeBytes: new TextEncoder().encode(`<settings enabled="true"/>`).byteLength,
        content: `<settings enabled="true"/>`,
        isBinary: false,
      },
    ]);

    const xmlBytes = new TextEncoder().encode(`<config version="1"/>`);
    const invalidUtf8Xml = new Uint8Array([0x3c, 0xff, 0x3e]);
    const parsedVersion = parseVersionModulesContent({
      scriptName: "edge",
      versionId: "ver-xml",
      mainModule: "settings.xml",
      modules: [
        {
          name: "settings.xml",
          content_type: "application/xml",
          content_base64: uint8ArrayToBase64(xmlBytes),
        },
        {
          name: "corrupt.xml",
          content_type: "application/xml",
          content_base64: uint8ArrayToBase64(invalidUtf8Xml),
        },
      ],
    });
    expect(parsedVersion.modules).toEqual([
      {
        filename: "settings.xml",
        contentType: "application/xml",
        sizeBytes: xmlBytes.byteLength,
        content: `<config version="1"/>`,
        isBinary: false,
      },
      {
        filename: "corrupt.xml",
        contentType: "application/xml",
        sizeBytes: invalidUtf8Xml.byteLength,
        isBinary: true,
      },
    ]);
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

  it("distinguishes pre-dispatch abort from post-dispatch abort in cfApiFetch, cfApiFetchRawBytes, and runCloudflareMutation", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const aborted = new AbortController();
    aborted.abort("caller-cancelled");

    await expect(
      cfApiFetch(async () => "tok", "POST", "/accounts/acct/workers/scripts/edge/versions", {
        body: makeValidUploadBody(),
        signal: aborted.signal,
      }),
    ).rejects.toBeInstanceOf(CloudflarePreDispatchAbortError);
    await expect(
      cfApiFetchRawBytes(async () => "tok", "GET", "/accounts/acct/workers/scripts/edge", {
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
          if (req.url.endsWith(`/workers/workers/${workerId}/versions/latest?include=modules`)) {
            // Simulate concurrent refresh rotating token while Step 2 is in flight.
            activeToken = "tok-narrow";
            return cfOkJson({ id: "ver-1", modules: [] });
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
        getGrantedScopes: () => CONTENT_READ_SCOPES,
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
        const isStep2 = req.url.endsWith(`/workers/workers/${workerId}/versions/latest?include=modules`);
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
        return cfOkJson({ id: "ver-1", modules: [] });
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
        { getGrantGeneration: () => 1, getGrantedScopes: () => CONTENT_READ_SCOPES },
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
          if (url.endsWith(`/workers/workers/${workerId}/versions/latest?include=modules`)) {
            return Response.json(
              { success: false, errors: [{ code: routingCode, message: "No route for the URI" }] },
              { status: 404 },
            );
          }
          return new Response("Unexpected", { status: 500 });
        }),
      );
      await expect(
        probeCloudflareSubresourceAccess("tok", contentSub, {
          grantedScopes: CONTENT_READ_SCOPES,
        }),
      ).rejects.toThrow(/Indeterminate Cloudflare observer probe error/);
    }

    // Definitive 404/10007 version-not-found remains a denial (returns false)
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${workerId}`)) {
          return cfOkJson({ id: workerId, name: "billing-worker" });
        }
        if (url.endsWith(`/workers/workers/${workerId}/versions/latest?include=modules`)) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "Script not found" }] },
            { status: 404 },
          );
        }
        return new Response("Unexpected", { status: 500 });
      }),
    );
    expect(
      await probeCloudflareSubresourceAccess("tok", contentSub, {
        grantedScopes: CONTENT_READ_SCOPES,
      }),
    ).toBe(false);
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
        if (url.endsWith(`/workers/workers/${workerId}/versions/latest?include=modules`)) {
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
        grantedScopes: CONTENT_READ_SCOPES,
      }),
    ).rejects.toThrow(/Indeterminate Cloudflare observer probe error/);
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
    await cfApiFetch("tok", "PUT", SECRETS_PATH, { body: multipartBlob });
    await cfApiFetch("tok", "PUT", SECRETS_PATH, { body: new URLSearchParams({ a: "1" }) });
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

    const uploadErr = await runCloudflareMutation(
      () =>
        cfApiFetch(async () => "tok", "POST", VERSIONS_PATH, {
          body: makeValidUploadBody(),
        }),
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
      cfApiFetch("pinned-static-token", "POST", VERSIONS_PATH, {
        body: makeValidUploadBody(),
      }),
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
      await cfApiFetch(async () => "tok", "POST", VERSIONS_PATH, {
        body: makeValidUploadBody(),
      });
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
        () => cfApiFetch("tok", "POST", VERSIONS_PATH, { body: makeValidUploadBody() }),
        { outcomeSpec: DELETE_WORKER_SPEC },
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

    // Untyped .bin multipart part stays binary, while explicit text/plain overrides .bin extension and single-file JS stays text
    const binPart = enc.encode(`--${b}\r\nContent-Disposition: form-data; name="data.bin"\r\n\r\nhello-utf8\r\n--${b}--\r\n`);
    const parsedBin = await parseWorkerScriptContent("w", `multipart/form-data; boundary=${b}`, binPart);
    expect(parsedBin.modules[0]).toMatchObject({ filename: "data.bin", isBinary: true, contentType: "application/octet-stream" });
    const textBinPart = enc.encode(`--${b}\r\nContent-Disposition: form-data; name="message.bin"\r\nContent-Type: text/plain\r\n\r\nhello-text\r\n--${b}--\r\n`);
    const parsedTextBin = await parseWorkerScriptContent("w", `multipart/form-data; boundary=${b}`, textBinPart);
    expect(parsedTextBin.modules[0]).toMatchObject({ filename: "message.bin", isBinary: false, contentType: "text/plain", content: "hello-text" });
    const parsedVersionTextBin = parseVersionModulesContent({
      scriptName: "w",
      versionId: "v1",
      modules: [{ name: "message.bin", content_type: "text/plain", content_base64: uint8ArrayToBase64(enc.encode("hello-text")) }],
    });
    expect(parsedVersionTextBin.modules[0]).toMatchObject({ filename: "message.bin", isBinary: false, contentType: "text/plain", content: "hello-text" });
    const parsedJs = await parseWorkerScriptContent("w", "application/javascript", enc.encode("export default 1;"));
    expect(parsedJs.modules[0]).toMatchObject({ filename: "w.js", isBinary: false, content: "export default 1;" });

    // HTTP 206 Partial Content must fail closed instead of being parsed as a complete Worker script
    await expect(
      parseWorkerScriptContent("w", "application/javascript", enc.encode("export default 1;"), 206),
    ).rejects.toBeInstanceOf(CloudflareUpstreamError);

    // parseVersionModulesContent rejects non-array modules and malformed module entries
    expect(() => parseVersionModulesContent({ scriptName: "w", versionId: "v1", modules: {} as unknown as [] })).toThrow(/malformed/);
    expect(() => parseVersionModulesContent({ scriptName: "w", versionId: "v1", modules: [{ name: "index.js", content_base64: 12345 } as unknown as { name: string; content_base64: string }] })).toThrow(/malformed/);
    expect(() => parseVersionModulesContent({ scriptName: "w", versionId: "v1", modules: [{ name: "index.js" } as unknown as { name: string; content_base64: string }] })).toThrow(/malformed/);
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
      body: makeValidUploadBody(),
    }).catch((e: unknown) => e);
    expect(writeErr).toBeInstanceOf(CloudflareTransportError);
    expect((writeErr as CloudflareTransportError).failureKind).toBe("timeout");
    expect((writeErr as CloudflareTransportError).mayHaveMutated).toBe(true);
    expect((writeErr as Error).message).not.toContain(ACCT);
    expect((writeErr as Error).message).not.toContain("secret-tok-777");
    await expect(
      runCloudflareMutation(
        () =>
          cfApiFetch("secret-tok-777", "POST", VERSIONS_PATH, {
            body: makeValidUploadBody(),
          }),
        { outcomeSpec: UPLOAD_SPEC },
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });

  it("enforces compiled upload blobTransport policy on POST /versions via buildWorkerVersionUploadBody", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // Rejects raw JSON string, raw FormData, raw Blob, URLSearchParams, omitted body, and Content-Type overrides pre-dispatch.
    for (const invalidInit of [
      {},
      { body: JSON.stringify({ main_module: "index.js" }) },
      { body: new FormData() },
      { body: new Blob(["--b\r\n--b--"], { type: "multipart/form-data; boundary=b" }) },
      { body: new URLSearchParams({ a: "1" }) },
      { body: () => new FormData() },
      {
        body: makeValidUploadBody(),
        headers: { "Content-Type": "application/json" },
      },
    ]) {
      await expect(
        cfApiFetch(
          "tok",
          "POST",
          VERSIONS_PATH,
          invalidInit as unknown as Parameters<typeof cfApiFetch>[3],
        ),
      ).rejects.toBeInstanceOf(ActionApplyError);
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // Validated upload handles cannot be misused on non-upload routes.
    await expect(
      cfApiFetch("tok", "PUT", SECRETS_PATH, { body: makeValidUploadBody() }),
    ).rejects.toBeInstanceOf(ActionApplyError);
    expect(fetchMock).not.toHaveBeenCalled();

    // Enforces media type, reserved part name, safe filename, part count, and byte cap inside buildWorkerVersionUploadBody.
    expect(() =>
      buildWorkerVersionUploadBody({
        mediaType: "application/json",
        metadata: { main_module: "index.js" },
        modules: [{ filename: "index.js", contentType: "application/javascript+module", bytes: "x" }],
      }),
    ).toThrow(/media type/i);
    expect(() =>
      buildWorkerVersionUploadBody({
        metadata: { main_module: "index.js" },
        modules: [{ filename: "metadata", contentType: "application/javascript+module", bytes: "x" }],
      }),
    ).toThrow(/reserved/i);
    expect(() =>
      buildWorkerVersionUploadBody({
        metadata: { main_module: "index.js" },
        modules: [{ filename: "../escape.js", contentType: "application/javascript+module", bytes: "x" }],
      }),
    ).toThrow(/invalid path segment/i);
    expect(() =>
      buildWorkerVersionUploadBody({
        metadata: { main_module: "index.js" },
        modules: [{ filename: "doc.pdf", contentType: "application/pdf", bytes: "x" }],
      }),
    ).toThrow(/Unsupported Cloudflare Worker module content type/i);
    expect(() =>
      buildWorkerVersionUploadBody({
        metadata: { main_module: "index.js" },
        modules: [],
      }),
    ).toThrow(/at least one module/i);

    const uploadPolicy =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!
        .blobTransport!;
    expect(() =>
      buildWorkerVersionUploadBody({
        metadata: { main_module: "index.js" },
        modules: Array.from({ length: uploadPolicy.upload!.maxParts + 1 }, (_, i) => ({
          filename: `mod-${i}.js`,
          contentType: "application/javascript+module",
          bytes: "x",
        })),
      }),
    ).toThrow(/exceeds maximum module count/i);
    expect(() =>
      buildWorkerVersionUploadBody({
        metadata: { main_module: "index.js" },
        modules: [
          {
            filename: "huge.wasm",
            contentType: "application/wasm",
            bytes: new Uint8Array(uploadPolicy.maxBytes + 1),
          },
        ],
      }),
    ).toThrow(/exceeds maximum size/i);

    // Validated factory builds FormData with metadata.json and module parts.
    let seenMetaType: string | null = null;
    let seenModuleType: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const form = await req.formData();
        const metaPart = form.get("metadata");
        const modPart = form.get("index.js");
        seenMetaType = metaPart instanceof Blob ? metaPart.type : null;
        seenModuleType = modPart instanceof Blob ? modPart.type : null;
        return cfOkJson({ id: "00000001-0001-4000-8000-000000000123" });
      }),
    );
    const res = await cfApiFetch("tok", "POST", VERSIONS_PATH, {
      body: () => makeValidUploadBody(),
    });
    expect(res).toEqual({ id: "00000001-0001-4000-8000-000000000123" });
    expect(seenMetaType).toBe("application/json");
    expect(seenModuleType).toBe("application/javascript+module");
  });

  it("requires a source-capable OAuth scope for worker-content probes and enforces scope narrowing on refresh", async () => {
    expect(hasWorkerContentReadOAuthScope(undefined)).toBe(false);
    expect(hasWorkerContentReadOAuthScope(["workers-scripts.metadata_read"])).toBe(false);
    expect(hasWorkerContentReadOAuthScope(["workers-tail.read"])).toBe(false);
    for (const scope of [
      "workers-scripts.content_read",
      "workers-scripts.read",
      "workers-scripts.write",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]) {
      expect(hasWorkerContentReadOAuthScope([scope]), scope).toBe(true);
    }

    // Refreshable tokenGetter must supply getGrantedScopes for worker-content probes.
    await expect(
      probeCloudflareSubresourceAccess(async () => "tok", TEST_CONTENT_SUB, {
        getGrantGeneration: () => 1,
      }),
    ).rejects.toThrow(/requires options\.getGrantedScopes/i);

    // Mid-probe scope narrowing on token rotation must deny instead of returning a stale true.
    let activeTok = "tok-content";
    let activeScopes: readonly string[] = ["workers-scripts.content_read"];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "edge" });
        }
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}/versions/latest?include=modules`)) {
          // Simulate concurrent refresh that narrows scopes to metadata-only while Step 2 is in flight.
          activeTok = "tok-meta-only";
          activeScopes = ["workers-scripts.metadata_read"];
          return cfOkJson({ id: "00000001-0001-4000-8000-000000000001", modules: [] });
        }
        return new Response("Unexpected", { status: 500 });
      }),
    );

    expect(
      await probeCloudflareSubresourceAccess(async () => activeTok, TEST_CONTENT_SUB, {
        getGrantGeneration: () => 1,
        getGrantedScopes: () => activeScopes,
      }),
    ).toBe(false);
  });

  it("rejects malformed module entries in parseVersionModulesContent", () => {
    expect(() =>
      parseVersionModulesContent({
        scriptName: "W",
        versionId: "v1",
        modules: [{ name: "index.js" } as unknown as { name: string; content_base64: string }],
      }),
    ).toThrow(/malformed/i);
  });

  it("verifies durable worker-version and direct legacy-version subresource probes and rejects name-swap races", async () => {
    const versionId = "00000001-0001-4000-8000-000000000001";
    const versionSub = `account/${TEST_ACCT}/worker-version/${TEST_WORKER_ID}`;
    const legacyVersionSub = `account/${TEST_ACCT}/worker/${TEST_WORKER_ID}/legacy-version/${versionId}`;

    // Modern 3-fragment version-UUID subresource IDs and malformed legacy-version IDs are rejected before contacting Cloudflare.
    const rejectFetch = vi.fn();
    vi.stubGlobal("fetch", rejectFetch);
    expect(
      await probeCloudflareSubresourceAccess("tok", `account/${TEST_ACCT}/worker/${TEST_WORKER_ID}/version/${versionId}`),
    ).toBe(false);
    expect(
      await probeCloudflareSubresourceAccess("tok", `account/${TEST_ACCT}/worker/${TEST_WORKER_ID}/legacy-version/not-a-uuid`),
    ).toBe(false);
    expect(rejectFetch).not.toHaveBeenCalled();

    // 1. Modern worker-version probe checks GET /workers/workers/{worker_id}/versions/latest without include=modules.
    const seenModernUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        seenModernUrls.push(url);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}/versions/latest`)) {
          return cfOkJson({ id: versionId, number: 1 });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", versionSub)).toBe(true);
    expect(seenModernUrls.some((u) => u.includes("include=modules"))).toBe(false);

    // 2. Modern worker-version probe returns false when modern version GET returns 403.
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

    // 3. Legacy version probe checks the observed version UUID directly and re-checks immutable Worker identity + name after legacy read.
    let workerGets = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        const parsed = new URL(url);
        if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({
            id: TEST_WORKER_ID,
            name: ++workerGets === 1 ? "billing-worker" : "renamed-worker",
          });
        }
        if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions/${versionId}`)) {
          return cfOkJson({ id: versionId, number: 1 });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", legacyVersionSub)).toBe(false);

    // 4. Legacy version probe succeeds directly without calling listVersions (so schema-valid items omitting `id` cannot cause false denials - Pass 10 Finding 1).
    const directLegacyUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        directLegacyUrls.push(url);
        const parsed = new URL(url);
        if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions/${versionId}`)) {
          return cfOkJson({ id: versionId, number: 1 });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", legacyVersionSub)).toBe(true);
    expect(directLegacyUrls.some((u) => u.includes(`/workers/scripts/billing-worker/versions?`))).toBe(false);

    // 4b. Expired historical legacy version (explicit 404) falls back to a live version UUID from listVersions (Pass 7 Finding 1).
    const liveVersionId = "00000002-0002-4000-8000-000000000002";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        const parsed = new URL(url);
        if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions/${versionId}`)) {
          return Response.json(
            { success: false, errors: [{ code: 100146, message: "Version not found" }], messages: [] },
            { status: 404 },
          );
        }
        if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions`)) {
          return cfOkJson({ items: [{ number: 3 }, { id: liveVersionId, number: 2 }] });
        }
        if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions/${liveVersionId}`)) {
          return cfOkJson({ id: liveVersionId, number: 2 });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", legacyVersionSub)).toBe(true);

    // 4c. 403 on observed legacy version denies directly without falling back to listVersions.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        const parsed = new URL(url);
        if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions/${versionId}`)) {
          return Response.json(
            { success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] },
            { status: 403 },
          );
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", legacyVersionSub)).toBe(false);

    // 4d. Indeterminate 404 (unrecognized Cloudflare code) propagates instead of falling back to listVersions (Pass 12 Finding 1).
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        const parsed = new URL(url);
        if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions/${versionId}`)) {
          return Response.json(
            { success: false, errors: [{ code: 99999, message: "Unrecognized not found" }], messages: [] },
            { status: 404 },
          );
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    await expect(probeCloudflareSubresourceAccess("tok", legacyVersionSub)).rejects.toThrow(
      /Indeterminate Cloudflare observer probe error/,
    );

    // 5. worker-content and worker-legacy-content probes verify version/raw content + scope check.
    const legacyContentSub = `account/${TEST_ACCT}/worker-legacy-content/${TEST_WORKER_ID}`;
    const seenUrls: string[] = [];
    const jsResp = () =>
      new Response('addEventListener("fetch", () => {});', {
        status: 200,
        headers: { "content-type": "application/javascript" },
      });
    const stubProbe = (handler: (url: string) => Response) =>
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => handler(input instanceof Request ? input.url : String(input))),
      );
    stubProbe((url) => {
      seenUrls.push(url);
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
        return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
      }
      if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}/versions/latest`)) {
        if (parsed.searchParams.get("include") === "modules") return cfOkJson({ id: versionId, number: 1, modules: [] });
        return cfOkJson({ id: versionId, number: 1 });
      }
      if (parsed.pathname.endsWith(`/workers/scripts/billing-worker`)) return jsResp();
      throw new Error(`Unexpected URL ${url}`);
    });
    const contentOpts = { grantedScopes: ["workers-scripts.content_read"] };
    expect(await probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB, contentOpts)).toBe(true);
    expect(seenUrls.some((u) => u.endsWith(`/versions/latest?include=modules`))).toBe(true);
    expect(await probeCloudflareSubresourceAccess("tok", legacyContentSub, contentOpts)).toBe(true);
    expect(await probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB, { grantedScopes: ["workers-scripts.metadata_read"] })).toBe(false);

    // 5b. worker-content denies when include=modules returns 403 even if metadata-only succeeds (Pass 2 Finding 1)
    stubProbe((url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
        return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
      }
      if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}/versions/latest`)) {
        if (parsed.searchParams.get("include") === "modules") {
          return Response.json({ success: false, errors: [{ code: 10023, message: "Forbidden" }] }, { status: 403 });
        }
        return cfOkJson({ id: versionId, number: 1 });
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    expect(await probeCloudflareSubresourceAccess("tok", versionSub, contentOpts)).toBe(true);
    expect(await probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB, contentOpts)).toBe(false);

    // 5c. Metadata-only 200 payload (missing `modules` array) denies worker-content and legacy version-content (Pass 3 Finding 1)
    const legacyVersionContentSub = `account/${TEST_ACCT}/worker-content/${TEST_WORKER_ID}/legacy-version/${versionId}`;
    stubProbe((url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
        return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
      }
      if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions`)) {
        return cfOkJson({ items: [{ id: versionId, number: 1 }] });
      }
      if (url.includes(`/versions/`)) {
        return cfOkJson({ id: versionId, number: 1, main_module: "index.js" });
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    expect(await probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB, contentOpts)).toBe(false);
    expect(await probeCloudflareSubresourceAccess("tok", legacyVersionContentSub, contentOpts)).toBe(false);
    // Metadata-only subresources still succeed on the same metadata-only response.
    expect(await probeCloudflareSubresourceAccess("tok", versionSub, contentOpts)).toBe(true);
    expect(await probeCloudflareSubresourceAccess("tok", legacyVersionSub, contentOpts)).toBe(true);

    // 5d. Assets-only (`modules: []`, no `main_module`) succeeds, while empty `modules: []` with `main_module` set fails as indeterminate.
    stubProbe((url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
        return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
      }
      if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions`)) {
        return cfOkJson({ items: [{ id: versionId, number: 1 }] });
      }
      if (url.includes(`/versions/`)) {
        return cfOkJson({ id: versionId, number: 1, modules: [] });
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    expect(await probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB, contentOpts)).toBe(true);
    expect(await probeCloudflareSubresourceAccess("tok", legacyVersionContentSub, contentOpts)).toBe(true);
    expect(
      await probeCloudflareSubresourceAccess("tok", legacyVersionContentSub, {
        grantedScopes: ["workers-scripts.metadata_read"],
      }),
    ).toBe(false);

    stubProbe((url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
        return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
      }
      if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions`)) {
        return cfOkJson({ items: [{ id: versionId, number: 1 }] });
      }
      if (url.includes(`/versions/`)) {
        return cfOkJson({ id: versionId, number: 1, main_module: "index.js", modules: [] });
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    await expect(probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB, contentOpts)).rejects.toThrow(/Indeterminate/i);
    await expect(probeCloudflareSubresourceAccess("tok", legacyVersionContentSub, contentOpts)).rejects.toThrow(/Indeterminate/i);

    // 5e. Malformed base64 or oversized module bundles fail as indeterminate (Pass 4 Finding 1)
    stubProbe((url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
        return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
      }
      if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions`)) {
        return cfOkJson({ items: [{ id: versionId, number: 1 }] });
      }
      if (url.includes(`/versions/`)) {
        return cfOkJson({
          id: versionId,
          number: 1,
          main_module: "index.js",
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: "!!!not-valid-base64!!!" }],
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    await expect(probeCloudflareSubresourceAccess("tok", TEST_CONTENT_SUB, contentOpts)).rejects.toThrow(/Indeterminate/i);
    await expect(probeCloudflareSubresourceAccess("tok", legacyVersionContentSub, contentOpts)).rejects.toThrow(/Indeterminate/i);

    // 6. Legacy content probe rejects 403 and name-swap races.
    stubProbe((url) =>
      url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)
        ? cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" })
        : Response.json(
            { success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] },
            { status: 403 },
          ),
    );
    expect(await probeCloudflareSubresourceAccess("tok", legacyContentSub, contentOpts)).toBe(false);

    let legacyGets = 0;
    stubProbe((url) => {
      if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
        return cfOkJson({
          id: TEST_WORKER_ID,
          name: ++legacyGets === 1 ? "billing-worker" : "renamed-worker",
        });
      }
      if (url.endsWith(`/workers/scripts/billing-worker`)) return jsResp();
      throw new Error(`Unexpected URL ${url}`);
    });
    expect(await probeCloudflareSubresourceAccess("tok", legacyContentSub, contentOpts)).toBe(false);

    // 7. Indeterminate raw script probe response fails closed with error.
    stubProbe((url) =>
      url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)
        ? cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" })
        : new Response("not-multipart", { status: 200, headers: { "content-type": "text/html" } }),
    );
    await expect(
      probeCloudflareSubresourceAccess("tok", legacyContentSub, contentOpts),
    ).rejects.toThrow(/Indeterminate Cloudflare observer probe error/);

    // 8. Plain upstream 403 (observerIndeterminate: true) throws instead of returning false (Finding #2).
    stubProbe(() => new Response("Forbidden by proxy", { status: 403 }));
    await expect(probeCloudflareSubresourceAccess("tok", versionSub)).rejects.toThrow(
      /Indeterminate Cloudflare observer probe error/,
    );

    // 9. Legacy version reply omitting optional `id` succeeds when pinned identity holds, while mismatched `id` returns false (Finding #5).
    stubProbe((url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
        return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
      }
      if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions`)) {
        return cfOkJson({ items: [{ id: versionId, number: 1 }] });
      }
      if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions/${versionId}`)) {
        return cfOkJson({ number: 1, resources: {} });
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    expect(await probeCloudflareSubresourceAccess("tok", legacyVersionSub)).toBe(true);

    stubProbe((url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
        return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
      }
      if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions`)) {
        return cfOkJson({ items: [{ id: versionId, number: 1 }] });
      }
      if (parsed.pathname.endsWith(`/workers/scripts/billing-worker/versions/${versionId}`)) {
        return cfOkJson({ id: "00000002-0002-4000-8000-000000000002", number: 2 });
      }
      throw new Error(`Unexpected URL ${url}`);
    });
    expect(await probeCloudflareSubresourceAccess("tok", legacyVersionSub)).toBe(false);
  });
});
