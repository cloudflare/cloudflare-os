import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { GLOBAL_SUBRESOURCE_ID } from "@gadgets/gatekeeper-kit/subresource-ids";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALLOWED_WORKER_UPLOAD_MODULE_MEDIA_TYPES,
  buildWorkerVersionUploadBody,
  cfApiFetch,
  cfApiFetchRawBytes,
  classifyCloudflarePreDispatchError,
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchAbortError,
  CloudflareResponseBodyReadError,
  CloudflareTransportError,
  fetchPaginatedPageWithBackoff,
  createVersionModulesCompactOptions,
  hasSourcemapCrowdedOutSource,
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
import { inferModuleContentType } from "../src/worker-script-actions.js";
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

  it("parseVersionModulesContent decodes base64 ES/JSON/binary modules and omits oversized text or compacted payloads (Pass 44 Finding 2)", async () => {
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

    const hugeBytes = MAX_SCRIPT_CONTENT_BYTES + 127; // exact multiple of 3 for clean base64 encoding
    const hugeBase64 = "A".repeat((hugeBytes / 3) * 4);
    const parsedHuge = parseVersionModulesContent({
      scriptName: "edge",
      versionId: "ver-huge",
      mainModule: "index.js",
      modules: [
        { name: "index.js", content_type: "application/javascript+module", content_base64: uint8ArrayToBase64(jsBytes) },
        { name: "big.js", content_type: "application/javascript+module", content_base64: hugeBase64 },
      ],
    });
    expect(parsedHuge.totalBytes).toBe(jsBytes.byteLength + hugeBytes);
    expect(parsedHuge.modules).toEqual([
      { filename: "index.js", contentType: "application/javascript+module", sizeBytes: jsBytes.byteLength, content: "export default { fetch() { return new Response('v1'); } };", isBinary: false },
      { filename: "big.js", contentType: "application/javascript+module", sizeBytes: hugeBytes, isBinary: false, contentOmitted: true },
    ]);

    // Streaming base64 compaction across chunks: keeps small modules inline, compacts oversized binary/text modules, and rejects invalid compacted base64
    const tinyBytes = new TextEncoder().encode("export default 1;");
    const compactOpts = { maxWireBytes: 1024 * 1024, maxInlineBytes: 32, omittedPrefix: "__test_omit_" };
    const bigB64 = `${"Pz8\\/".repeat(12)}`; // 48 base64 chars with JSON-escaped \/ -> 36 decoded valid UTF-8 bytes
    const validJson = `{"success":true,"errors":[],"messages":[],"result":{"id":"ver-c","main_module":"tiny.js","modules":[{"name":"tiny.js","content_type":"application/javascript+module","content_base64":"${uint8ArrayToBase64(tinyBytes)}"},{"name":"helper.wasm","content_type":"application/wasm","content_base64":"${"AAAA".repeat(24)}"},{"name":"huge.js","content_type":"application/javascript+module","content_base64":"${bigB64}"}]}}`;
    const enc = new TextEncoder().encode(validJson);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(c) { for (let i = 0; i < enc.byteLength; i += 7) c.enqueue(enc.subarray(i, i + 7)); c.close(); },
    }), { status: 200, headers: { "content-type": "application/json" } })));
    const client = createCloudflareClient(async () => "tok", {}, { maxResponseBytes: 4096, compactBase64: compactOpts });
    const resp = await client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
      path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "w-1", version_id: "ver-c" },
      query: { include: "modules" },
    });
    const resObj = (resp.data as { result: { main_module: string; modules: readonly unknown[] } }).result;
    const compacted = parseVersionModulesContent({
      scriptName: "edge",
      versionId: "ver-c",
      mainModule: resObj.main_module,
      modules: resObj.modules,
      omittedPrefix: compactOpts.omittedPrefix,
    });
    expect(compacted.modules).toEqual([
      { filename: "tiny.js", contentType: "application/javascript+module", sizeBytes: tinyBytes.byteLength, content: "export default 1;", isBinary: false },
      { filename: "helper.wasm", contentType: "application/wasm", sizeBytes: 72, isBinary: true },
      { filename: "huge.js", contentType: "application/javascript+module", sizeBytes: 36, isBinary: false, contentOmitted: true },
    ]);

    for (const badPayload of [`${"AAAA".repeat(16)}!`, "!".repeat(5000)]) {
      const badJson = `{"success":true,"errors":[],"messages":[],"result":{"id":"ver-bad","main_module":"index.js","modules":[{"name":"index.js","content_type":"application/javascript+module","content_base64":"${badPayload}"}]}}`;
      vi.stubGlobal("fetch", vi.fn(async () => new Response(badJson, { status: 200, headers: { "content-type": "application/json" } })));
      const badResp = await client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
        path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "w-1", version_id: "ver-bad" },
        query: { include: "modules" },
      });
      const badObj = (badResp.data as { result: { main_module: string; modules: readonly unknown[] } }).result;
      expect(() => parseVersionModulesContent({
        scriptName: "edge",
        versionId: "ver-bad",
        mainModule: badObj.main_module,
        modules: badObj.modules,
        omittedPrefix: compactOpts.omittedPrefix,
      })).toThrow(/invalid base64/i);
    }

    // Pass 45 Finding 1: binary modules under maxInlineBytes compact to markers (in both normal and reversed key order, including extension-only binaries) so they cannot crowd out readable text modules, while text/plain overrides on .bin stay inline
    const prodCompact = createVersionModulesCompactOptions();
    const prodClient = createCloudflareClient(async () => "tok", {}, { maxResponseBytes: MAX_VERSION_MODULES_RESPONSE_BYTES, compactBase64: prodCompact });
    const subBinBytes = 1_572_864; // 1.5 MiB each (< 2 MiB inline threshold); 2x base64 = 4 MiB > MAX_VERSION_MODULES_RESPONSE_BYTES (~3.16 MiB)
    const subBinB64 = "AAAA".repeat(subBinBytes / 3);
    const binTextOverride = new TextEncoder().encode("wrangler text rule on .bin");
    const trailingJs = new TextEncoder().encode("export default { fetch() { return new Response('readable'); } };");
    const binaryCrowdJson = `{"success":true,"errors":[],"messages":[],"result":{"id":"ver-bin","main_module":"index.js","modules":[`
      + `{"name":"sub1.wasm","content_type":"application/wasm","content_base64":"${subBinB64}"},`
      + `{"content_base64":"${subBinB64}","name":"sub2.wasm","content_type":"application/wasm"},`
      + `{"content_base64":"${subBinB64}","name":"ext-only.bin"},`
      + `{"name":"message.bin","content_type":"text/plain","content_base64":"${uint8ArrayToBase64(binTextOverride)}"},`
      + `{"name":"index.js","content_type":"application/javascript+module","content_base64":"${uint8ArrayToBase64(trailingJs)}"}`
      + `]}}`;
    const crowdEnc = new TextEncoder().encode(binaryCrowdJson);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(c) { for (let i = 0; i < crowdEnc.byteLength; i += 65_536) c.enqueue(crowdEnc.subarray(i, i + 65_536)); c.close(); },
    }), { status: 200, headers: { "content-type": "application/json" } })));
    const crowdResp = await prodClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
      path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "w-1", version_id: "ver-bin" },
      query: { include: "modules" },
    });
    const crowdObj = (crowdResp.data as { result: { main_module: string; modules: readonly unknown[] } }).result;
    const crowdParsed = parseVersionModulesContent({
      scriptName: "edge", versionId: "ver-bin", mainModule: crowdObj.main_module, modules: crowdObj.modules, omittedPrefix: prodCompact.omittedPrefix,
    });
    expect(crowdParsed.totalBytes).toBe(subBinBytes * 3 + binTextOverride.byteLength + trailingJs.byteLength);
    expect(crowdParsed.modules).toEqual([
      { filename: "sub1.wasm", contentType: "application/wasm", sizeBytes: subBinBytes, isBinary: true },
      { filename: "sub2.wasm", contentType: "application/wasm", sizeBytes: subBinBytes, isBinary: true },
      { filename: "ext-only.bin", contentType: "application/octet-stream", sizeBytes: subBinBytes, isBinary: true },
      { filename: "message.bin", contentType: "text/plain", sizeBytes: binTextOverride.byteLength, content: "wrangler text rule on .bin", isBinary: false },
      { filename: "index.js", contentType: "application/javascript+module", sizeBytes: trailingJs.byteLength, content: "export default { fetch() { return new Response('readable'); } };", isBinary: false },
    ]);

    // Pass 131 Finding 1: detect when an inlined .map crowded out a source module, and prefer executable source over .map in parseVersionModulesContent.
    const prefix = "__omitted_test__";
    const bigMapB64 = uint8ArrayToBase64(new Uint8Array(2_000_000).fill(0x6d));
    const smallMapB64 = uint8ArrayToBase64(new Uint8Array(16 * 1024).fill(0x73));
    const midJsB64 = uint8ArrayToBase64(new Uint8Array(120 * 1024).fill(0x6a));
    expect(hasSourcemapCrowdedOutSource([
      { name: "index.js.map", content_type: "application/source-map", content_base64: bigMapB64 },
      { name: "index.js", content_type: "application/javascript+module", content_base64: `${prefix}${100 * 1024}` },
    ], prefix)).toBe(true);
    expect(hasSourcemapCrowdedOutSource([
      { name: "index.js.map", content_type: "application/source-map", content_base64: smallMapB64 },
      { name: "index.js", content_type: "application/javascript+module", content_base64: `${prefix}${2_200_000}` },
    ], prefix)).toBe(false);
    expect(hasSourcemapCrowdedOutSource([
      { name: "index.js.map", content_type: "application/source-map", content_base64: smallMapB64 },
      { name: "index.js", content_type: "application/javascript+module", content_base64: midJsB64 },
    ], prefix)).toBe(false);
    const mapPrioritized = parseVersionModulesContent({
      scriptName: "edge",
      versionId: "ver-map-first",
      mainModule: "index.js",
      modules: [
        { name: "index.js.map", content_type: "application/source-map", content_base64: bigMapB64 },
        { name: "index.js", content_type: "application/javascript+module", content_base64: midJsB64 },
      ],
    });
    expect(mapPrioritized.modules.map((m) => m.filename)).toEqual(["index.js.map", "index.js"]);
    expect(mapPrioritized.modules[0]).toMatchObject({ filename: "index.js.map", contentOmitted: true });
    expect(mapPrioritized.modules[1]).toMatchObject({ filename: "index.js", isBinary: false });
    expect(mapPrioritized.modules[1]?.contentOmitted).toBeUndefined();
    expect(mapPrioritized.modules[1]?.content?.length).toBe(120 * 1024);

    // Pass 116 Finding 2: escaped JSON property keys (e.g. "content\u005fbase64", "\u0072esult", "mod\u0075les", "content\u005ftype") match decoded keys for streaming compaction.
    const hugeEscapedBytes = 4 * 1024 * 1024; // > MAX_VERSION_MODULES_RESPONSE_BYTES (~3.16 MiB), raw base64 ~5.33 MiB
    const hugeEscapedB64 = "AAAA".repeat(hugeEscapedBytes / 3);
    const hugeEscapedDecodedBytes = Math.floor((hugeEscapedB64.length * 3) / 4);
    const escapedJson = `{"success":true,"errors":[],"messages":[],"\\u0072esult":{"id":"ver-esc","main_module":"index.js","mod\\u0075les":[`
      + `{"n\\u0061me":"huge.js","content\\u005ftype":"application/javascript+module","content\\u005fbase64":"${hugeEscapedB64}"},`
      + `{"content\\u005fbase64":"${subBinB64}","content\\u005ftype":"application\\u002fwasm","n\\u0061me":"rev.wasm"},`
      + `{"n\\u0061me":"index.js","content\\u005ftype":"application/javascript+module","content\\u005fbase64":"${uint8ArrayToBase64(trailingJs)}"}`
      + `]}}`;
    const escapedEnc = new TextEncoder().encode(escapedJson);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(c) {
        // Split across small chunks at the start so \u005f and other key escapes cross chunk boundaries, then stream remaining payload.
        let pos = 0;
        while (pos < Math.min(256, escapedEnc.byteLength)) { c.enqueue(escapedEnc.subarray(pos, pos + 3)); pos += 3; }
        while (pos < escapedEnc.byteLength) { c.enqueue(escapedEnc.subarray(pos, pos + 65_536)); pos += 65_536; }
        c.close();
      },
    }), { status: 200, headers: { "content-type": "application/json" } })));
    const escapedResp = await prodClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
      path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "w-1", version_id: "ver-esc" },
      query: { include: "modules" },
    });
    const escapedObj = (escapedResp.data as { result: { main_module: string; modules: readonly unknown[] } }).result;
    const escapedParsed = parseVersionModulesContent({
      scriptName: "edge", versionId: "ver-esc", mainModule: escapedObj.main_module, modules: escapedObj.modules, omittedPrefix: prodCompact.omittedPrefix,
    });
    expect(escapedParsed.totalBytes).toBe(hugeEscapedDecodedBytes + subBinBytes + trailingJs.byteLength);
    expect(escapedParsed.modules).toEqual([
      { filename: "huge.js", contentType: "application/javascript+module", sizeBytes: hugeEscapedDecodedBytes, isBinary: false, contentOmitted: true },
      { filename: "rev.wasm", contentType: "application/wasm", sizeBytes: subBinBytes, isBinary: true },
      { filename: "index.js", contentType: "application/javascript+module", sizeBytes: trailingJs.byteLength, content: "export default { fetch() { return new Response('readable'); } };", isBinary: false },
    ]);

    // Pass 45 Finding 2: crossing maxWireBytes or maxOutputBytes mid-stream cancels the body stream and releases the reader lock
    for (const [label, maxResponseBytes, maxWireBytes] of [["wire", 4096, 64], ["output", 64, 4096]] as const) {
      let canceled = false;
      let pulled = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(c) {
          pulled++;
          c.enqueue(new TextEncoder().encode(pulled === 1 ? `{"result":{"x":"${"a".repeat(80)}` : `${"b".repeat(80)}"}}`));
        },
        cancel() { canceled = true; },
      });
      const streamedResp = new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
      const cappedClient = createCloudflareClient(async () => "tok", {}, { maxResponseBytes, compactBase64: { ...compactOpts, maxWireBytes } });
      vi.stubGlobal("fetch", vi.fn(async () => streamedResp));
      await expect(cappedClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
        path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "w-1", version_id: `ver-cap-${label}` },
        query: { include: "modules" },
      })).rejects.toThrow(/body_too_large/);
      expect(canceled).toBe(true);
      expect(streamedResp.body?.locked).toBe(false);
    }

    // Pass 46 Finding 2: JSON-escaped slashes (`\/`) count decoded bytes toward maxInlineBytes, not raw escaped string length
    // 1,980,000 bytes of `???` encodes to base64 `Pz8/` (25% `/` chars -> +660,000 raw bytes when escaped as `\/`: 3,300,000 raw JSON chars > ceil(2MiB * 4 / 3) + 4 = 2,796,207, while decoded 1,980,000 <= 2,097,152 and total JSON < MAX_VERSION_MODULES_RESPONSE_BYTES)
    const slashText = "???".repeat(660_000);
    const slashB64 = uint8ArrayToBase64(new TextEncoder().encode(slashText));
    const escapedSlashB64 = slashB64.replaceAll("/", "\\/");
    expect(slashText.length).toBe(1_980_000);
    expect(escapedSlashB64.length).toBeGreaterThan(Math.ceil((MAX_SCRIPT_CONTENT_BYTES * 4) / 3) + 4);
    for (const [label, b64] of [["plain", slashB64], ["escaped", escapedSlashB64]] as const) {
      const json = `{"success":true,"errors":[],"messages":[],"result":{"id":"ver-${label}","main_module":"index.js","modules":[{"name":"index.js","content_type":"application/javascript+module","content_base64":"${b64}"}]}}`;
      expect(json.length).toBeLessThan(MAX_VERSION_MODULES_RESPONSE_BYTES);
      vi.stubGlobal("fetch", vi.fn(async () => new Response(json, { status: 200, headers: { "content-type": "application/json" } })));
      const resp = await prodClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
        path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "w-1", version_id: `ver-${label}` }, query: { include: "modules" },
      });
      const obj = (resp.data as { result: { main_module: string; modules: readonly unknown[] } }).result;
      const parsed = parseVersionModulesContent({
        scriptName: "edge", versionId: `ver-${label}`, mainModule: obj.main_module, modules: obj.modules, omittedPrefix: prodCompact.omittedPrefix,
      });
      expect(parsed.modules).toEqual([{
        filename: "index.js", contentType: "application/javascript+module", sizeBytes: 1_980_000, content: slashText, isBinary: false,
      }]);
    }
    // Separate raw output cap still spills when escaped payload exceeds maxOutputBytes
    const smallCapClient = createCloudflareClient(async () => "tok", {}, { maxResponseBytes: 4096, compactBase64: { ...compactOpts, maxInlineBytes: 4096 } });
    const rawSpillB64 = "Pz8\\/".repeat(1200); // 3,600 decoded bytes <= 4096 inline cap, 6,000 raw bytes > 4096 output cap
    const rawSpillJson = `{"success":true,"errors":[],"messages":[],"result":{"id":"ver-raw-spill","main_module":"index.js","modules":[{"name":"index.js","content_type":"application/javascript+module","content_base64":"${rawSpillB64}"}]}}`;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(rawSpillJson, { status: 200, headers: { "content-type": "application/json" } })));
    const rawSpillResp = await smallCapClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
      path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "w-1", version_id: "ver-raw-spill" }, query: { include: "modules" },
    });
    const rawSpillObj = (rawSpillResp.data as { result: { main_module: string; modules: readonly unknown[] } }).result;
    const rawSpillParsed = parseVersionModulesContent({
      scriptName: "edge", versionId: "ver-raw-spill", mainModule: rawSpillObj.main_module, modules: rawSpillObj.modules, omittedPrefix: compactOpts.omittedPrefix,
    });
      expect(rawSpillParsed.modules).toEqual([{
        filename: "index.js", contentType: "application/javascript+module", sizeBytes: 3600, isBinary: false, contentOmitted: true,
      }]);

      // Pass 48 Finding 1: omitted text modules (over shared 2 MiB inline budget) must spill immediately in the streaming compactor
      // so they do not crowd out smaller subsequent text modules that still fit the 2 MiB budget (matching parser-alone behavior).
      const mod1Bytes = 1536 * 1024;
      const mod2Bytes = 768 * 1024;
      const mod3Bytes = 448 * 1024;
      const mod1Text = "a".repeat(mod1Bytes);
      const mod2Text = "b".repeat(mod2Bytes);
      const mod3Text = "c".repeat(mod3Bytes);
      const mod1B64 = uint8ArrayToBase64(new TextEncoder().encode(mod1Text));
      const mod2B64 = uint8ArrayToBase64(new TextEncoder().encode(mod2Text));
      const mod3B64 = uint8ArrayToBase64(new TextEncoder().encode(mod3Text));
      const threeModResult = {
        id: "ver-p48-budget",
        main_module: "a.js",
        modules: [
          { name: "a.js", content_type: "application/javascript+module", content_base64: mod1B64 },
          { name: "b.js", content_type: "application/javascript+module", content_base64: mod2B64 },
          { name: "c.js", content_type: "application/javascript+module", content_base64: mod3B64 },
        ],
      };
      const parserAlone = parseVersionModulesContent({
        scriptName: "edge",
        versionId: "ver-p48-budget",
        mainModule: threeModResult.main_module,
        modules: threeModResult.modules,
      });
      const threeModJson = JSON.stringify({ success: true, errors: [], messages: [], result: threeModResult });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(threeModJson, { status: 200, headers: { "content-type": "application/json" } })));
      const threeModResp = await prodClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
        path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "W-1", version_id: "ver-p48-budget" },
        query: { include: "modules" },
      });
      const threeModObj = threeModResp.data as { result: { main_module: string; modules: readonly unknown[] } };
      const compactedThreeMod = parseVersionModulesContent({
        scriptName: "edge",
        versionId: "ver-p48-budget",
        mainModule: threeModObj.result.main_module,
        modules: threeModObj.result.modules,
        omittedPrefix: prodCompact.omittedPrefix,
      });
      expect(compactedThreeMod).toEqual(parserAlone);
      expect(compactedThreeMod.modules).toEqual([
        { filename: "a.js", contentType: "application/javascript+module", sizeBytes: mod1Bytes, content: mod1Text, isBinary: false },
        { filename: "b.js", contentType: "application/javascript+module", sizeBytes: mod2Bytes, isBinary: false, contentOmitted: true },
        { filename: "c.js", contentType: "application/javascript+module", sizeBytes: mod3Bytes, content: mod3Text, isBinary: false },
      ]);

      // Reversed-key-order binary module (`content_base64` before `name`/`content_type`) refunds inlineBytes on `}` so subsequent text fits
      const revBinBytes = 512 * 1024;
      const revBinB64 = uint8ArrayToBase64(new Uint8Array(revBinBytes).fill(0x42));
      const revBinJson = `{"success":true,"errors":[],"messages":[],"result":{"id":"ver-p48-revbin","main_module":"a.js","modules":[{"content_base64":"${revBinB64}","name":"helper.wasm","content_type":"application/wasm"},{"name":"a.js","content_type":"application/javascript+module","content_base64":"${mod1B64}"},{"name":"c.js","content_type":"application/javascript+module","content_base64":"${mod3B64}"}]}}`;
      vi.stubGlobal("fetch", vi.fn(async () => new Response(revBinJson, { status: 200, headers: { "content-type": "application/json" } })));
      const revBinResp = await prodClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
        path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "W-1", version_id: "ver-p48-revbin" },
        query: { include: "modules" },
      });
      const revBinObj = revBinResp.data as { result: { main_module: string; modules: readonly unknown[] } };
      const revBinParsed = parseVersionModulesContent({
        scriptName: "edge",
        versionId: "ver-p48-revbin",
        mainModule: revBinObj.result.main_module,
        modules: revBinObj.result.modules,
        omittedPrefix: prodCompact.omittedPrefix,
      });
      expect(revBinParsed.modules).toEqual([
        { filename: "helper.wasm", contentType: "application/wasm", sizeBytes: revBinBytes, isBinary: true },
        { filename: "a.js", contentType: "application/javascript+module", sizeBytes: mod1Bytes, content: mod1Text, isBinary: false },
        { filename: "c.js", contentType: "application/javascript+module", sizeBytes: mod3Bytes, content: mod3Text, isBinary: false },
      ]);

      // Pass 51 Finding 3: `content_base64` fields outside `result.modules[*]` (e.g. non-module result metadata or
      // nested sub-objects) are never compacted and never consume the 2 MiB `maxInlineBytes` budget for real modules
      // (128 KiB non-module + 1536 KiB a.js + 448 KiB c.js > 2048 KiB, yet both real modules stay inline).
      const nonModB64 = uint8ArrayToBase64(new Uint8Array(128 * 1024).fill(0x5a));
      const nestedModB64 = uint8ArrayToBase64(new TextEncoder().encode("nested-untouched"));
      const scopedJson = `{"success":true,"errors":[],"messages":[],"result":{"id":"ver-p51-scoped","main_module":"a.js","custom_meta":{"content_base64":"${nonModB64}","result":{"modules":[{"name":"fake.wasm","content_type":"application/wasm","content_base64":"${nestedModB64}"}]}},"modules":[{"name":"a.js","content_type":"application/javascript+module","extra":{"name":"fake.wasm","content_type":"application/wasm","content_base64":"${nestedModB64}"},"content_base64":"${mod1B64}"},{"name":"c.js","content_type":"application/javascript+module","content_base64":"${mod3B64}"}]}}`;
      vi.stubGlobal("fetch", vi.fn(async () => new Response(scopedJson, { status: 200, headers: { "content-type": "application/json" } })));
      const scopedResp = await prodClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
        path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "W-1", version_id: "ver-p51-scoped" },
        query: { include: "modules" },
      });
      const scopedObj = scopedResp.data as unknown as {
        result: {
          main_module: string;
          custom_meta: { content_base64: string; result: { modules: Array<{ content_base64: string }> } };
          modules: Array<{ extra?: { content_base64: string } }>;
        };
      };
      expect(scopedObj.result.custom_meta.content_base64).toBe(nonModB64);
      expect(scopedObj.result.custom_meta.result.modules[0]?.content_base64).toBe(nestedModB64);
      expect(scopedObj.result.modules[0]?.extra?.content_base64).toBe(nestedModB64);
      const scopedParsed = parseVersionModulesContent({
        scriptName: "edge",
        versionId: "ver-p51-scoped",
        mainModule: scopedObj.result.main_module,
        modules: scopedObj.result.modules,
        omittedPrefix: prodCompact.omittedPrefix,
      });
      expect(scopedParsed.modules).toEqual([
        { filename: "a.js", contentType: "application/javascript+module", sizeBytes: mod1Bytes, content: mod1Text, isBinary: false },
        { filename: "c.js", contentType: "application/javascript+module", sizeBytes: mod3Bytes, content: mod3Text, isBinary: false },
      ]);

      // Pass 55 Finding 3: JSON `\uXXXX` escapes inside compacted `content_base64` decode across chunk boundaries
      // before base64 validation and byte counting, while invalid/truncated escapes still fail closed.
      const escapedWasmB64 = String.raw`\u0041\u002b\u002f\u0041\u0020\u000a\u000d\u0009\u000c\f\n\r\tQUJDRA\u003d\u003d`;
      const escapedWasmJson = `{"success":true,"errors":[],"messages":[],"result":{"id":"ver-p55-uesc","main_module":"helper.wasm","modules":[{"name":"helper.wasm","content_type":"application/wasm","content_base64":"${escapedWasmB64}"}]}}`;
      const escapedWasmEnc = new TextEncoder().encode(escapedWasmJson);
      for (const step of [1, 3]) {
        vi.stubGlobal("fetch", vi.fn(async () => new Response(
          new ReadableStream<Uint8Array>({
            start(c) { for (let i = 0; i < escapedWasmEnc.byteLength; i += step) c.enqueue(escapedWasmEnc.subarray(i, i + step)); c.close(); },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )));
        const uescResp = await prodClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
          path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "W-1", version_id: "ver-p55-uesc" },
          query: { include: "modules" },
        });
        const uescObj = uescResp.data as { result: { main_module: string; modules: readonly unknown[] } };
        const uescParsed = parseVersionModulesContent({
          scriptName: "edge",
          versionId: "ver-p55-uesc",
          mainModule: uescObj.result.main_module,
          modules: uescObj.result.modules,
          omittedPrefix: prodCompact.omittedPrefix,
        });
        // 4 + 6 = 10 base64 data chars (+ 2 `=` padding) -> Math.floor((10 * 3) / 4) = 7 decoded bytes
        expect(uescParsed.modules).toEqual([
          { filename: "helper.wasm", contentType: "application/wasm", sizeBytes: 7, isBinary: true },
        ]);
      }
      // Invalid `\uXXXX` and non-base64 escapes inside compacted `content_base64` must still mark invalid
      for (const badEsc of [
        String.raw`AAAA\u0021`,
        String.raw`AAAA\uD83D`,
        String.raw`QUJ\u003dA`,
        String.raw`A\u003d\u003d\u003d`,
        String.raw`AAAA\b`,
        String.raw`AAAA\\`,
        String.raw`AAAA\"`,
      ]) {
        const badEscJson = `{"success":true,"errors":[],"messages":[],"result":{"id":"ver-p55-bad","main_module":"helper.wasm","modules":[{"name":"helper.wasm","content_type":"application/wasm","content_base64":"${badEsc}"}]}}`;
        vi.stubGlobal("fetch", vi.fn(async () => new Response(badEscJson, { status: 200, headers: { "content-type": "application/json" } })));
        const badEscResp = await prodClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
          path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "W-1", version_id: "ver-p55-bad" },
          query: { include: "modules" },
        });
        const badEscObj = badEscResp.data as { result: { main_module: string; modules: readonly unknown[] } };
        expect(() => parseVersionModulesContent({
          scriptName: "edge",
          versionId: "ver-p55-bad",
          mainModule: badEscObj.result.main_module,
          modules: badEscObj.result.modules,
          omittedPrefix: prodCompact.omittedPrefix,
        })).toThrow(/invalid base64/i);
      }
      // Incomplete `\u12` or non-hex `\u123g` inside compacted `content_base64` produces invalid marker (never throws silently as valid)
      for (const badHex of [String.raw`AAAA\u12`, String.raw`AAAA\u123g`]) {
        const badHexJson = `{"success":true,"errors":[],"messages":[],"result":{"id":"ver-p55-badhex","main_module":"helper.wasm","modules":[{"name":"helper.wasm","content_type":"application/wasm","content_base64":"${badHex}"}]}}`;

        const badHexEnc = new TextEncoder().encode(badHexJson);
        vi.stubGlobal("fetch", vi.fn(async () => new Response(
          new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < badHexEnc.byteLength; i++) c.enqueue(badHexEnc.subarray(i, i + 1)); c.close(); } }),
          { status: 200, headers: { "content-type": "application/json" } },
        )));
        const badHexResp = await prodClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
          path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "W-1", version_id: "ver-p55-badhex" },
          query: { include: "modules" },
        });
        const badHexObj = badHexResp.data as { result: { main_module: string; modules: readonly unknown[] } };
        expect(() => parseVersionModulesContent({
          scriptName: "edge",
          versionId: "ver-p55-badhex",
          mainModule: badHexObj.result.main_module,
          modules: badHexObj.result.modules,
          omittedPrefix: prodCompact.omittedPrefix,
        })).toThrow(/invalid base64/i);
      }

      // Pass 77 Finding 2: a 2 MiB `text/plain` module containing non-UTF-8 bytes (at start, end, or truncated EOF)
      // is classified as binary without charging the inline text budget, so a following `index.js` stays inline.
      const entryJs = "export default 1;\n";
      const entryJsBytes = new TextEncoder().encode(entryJs);
      const entryJsB64 = uint8ArrayToBase64(entryJsBytes);
      for (const [label, makeNonUtf8] of [
        ["leading-non-utf8", () => { const b = new Uint8Array(MAX_SCRIPT_CONTENT_BYTES).fill(0x61); b[0] = 0xff; return b; }],
        ["trailing-non-utf8", () => { const b = new Uint8Array(MAX_SCRIPT_CONTENT_BYTES).fill(0x61); b[b.byteLength - 1] = 0xfe; return b; }],
        ["truncated-multibyte-eof", () => { const b = new Uint8Array(MAX_SCRIPT_CONTENT_BYTES).fill(0x61); b[b.byteLength - 3] = 0xf0; b[b.byteLength - 2] = 0x9f; b[b.byteLength - 1] = 0x98; return b; }],
      ] as const) {
        const rawBinText = makeNonUtf8();
        const binTextB64 = uint8ArrayToBase64(rawBinText);
        const modPayload = {
          id: `ver-p77-${label}`,
          main_module: "index.js",
          modules: [
            { name: "blob.txt", content_type: "text/plain", content_base64: binTextB64 },
            { name: "index.js", content_type: "application/javascript+module", content_base64: entryJsB64 },
          ],
        };
        const expected = parseVersionModulesContent({
          scriptName: "edge",
          versionId: modPayload.id,
          mainModule: modPayload.main_module,
          modules: modPayload.modules,
        });
        expect(expected.modules).toEqual([
          { filename: "blob.txt", contentType: "text/plain", sizeBytes: MAX_SCRIPT_CONTENT_BYTES, isBinary: true },
          { filename: "index.js", contentType: "application/javascript+module", sizeBytes: entryJsBytes.byteLength, content: entryJs, isBinary: false },
        ]);
        const rawJson = JSON.stringify({ success: true, errors: [], messages: [], result: modPayload });
        const rawEnc = new TextEncoder().encode(rawJson);
        vi.stubGlobal("fetch", vi.fn(async () => new Response(
          new ReadableStream<Uint8Array>({
            start(c) { for (let i = 0; i < rawEnc.byteLength; i += 65_537) c.enqueue(rawEnc.subarray(i, i + 65_537)); c.close(); },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )));
        const resp = await prodClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
          path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "W-1", version_id: modPayload.id },
          query: { include: "modules" },
        });
        const respObj = resp.data as { result: { main_module: string; modules: readonly unknown[] } };
        const parsed = parseVersionModulesContent({
          scriptName: "edge",
          versionId: modPayload.id,
          mainModule: respObj.result.main_module,
          modules: respObj.result.modules,
          omittedPrefix: prodCompact.omittedPrefix,
        });
        expect(parsed).toEqual(expected);
      }

      // Pass 77 Finding 2 (UTF-8 edge cases): valid multi-byte UTF-8 (2/3/4-byte) stays inline, while invalid UTF-8
      // sequences (overlong, surrogate, >U+10FFFF) compact as binary without charging inlineBytes.
      // Includes 'A' (0), 'a' (26), '0' (52) base64 alphabet boundary chars ("acKA" -> "i\u0080", "0YAA" -> "\u0440\u0000").
      const validUtf8 = "i\u0080\u0440\u0000 café 日本語 \u{1F680}";
      const validUtf8Bytes = new TextEncoder().encode(validUtf8);
      const validUtf8B64 = uint8ArrayToBase64(validUtf8Bytes);
      for (const [label, badBytes] of [
        ["overlong", new Uint8Array([0xc0, 0x80])],
        ["surrogate", new Uint8Array([0xed, 0xa0, 0x80])],
        ["above-max", new Uint8Array([0xf4, 0x90, 0x80, 0x80])],
      ] as const) {
        const edgeJson = JSON.stringify({
          success: true, errors: [], messages: [],
          result: {
            id: `ver-p77-utf8-${label}`,
            main_module: "index.js",
            modules: [
              { name: `${label}.txt`, content_type: "text/plain", content_base64: uint8ArrayToBase64(badBytes) },
              { name: "index.js", content_type: "application/javascript+module", content_base64: validUtf8B64 },
            ],
          },
        });
        vi.stubGlobal("fetch", vi.fn(async () => new Response(edgeJson, { status: 200, headers: { "content-type": "application/json" } })));
        const edgeResp = await prodClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
          path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "W-1", version_id: `ver-p77-utf8-${label}` },
          query: { include: "modules" },
        });
        const edgeObj = edgeResp.data as { result: { main_module: string; modules: readonly unknown[] } };
        const edgeParsed = parseVersionModulesContent({
          scriptName: "edge",
          versionId: `ver-p77-utf8-${label}`,
          mainModule: edgeObj.result.main_module,
          modules: edgeObj.result.modules,
          omittedPrefix: prodCompact.omittedPrefix,
        });
        expect(edgeParsed.modules).toEqual([
          { filename: `${label}.txt`, contentType: "text/plain", sizeBytes: badBytes.byteLength, isBinary: true },
          { filename: "index.js", contentType: "application/javascript+module", sizeBytes: validUtf8Bytes.byteLength, content: validUtf8, isBinary: false },
        ]);
      }

      // Pass 77 Finding 2 (invalid base64 after non-UTF-8 bytes still fails closed)
      const badAfterBinJson = `{"success":true,"errors":[],"messages":[],"result":{"id":"ver-p77-badb64","main_module":"blob.txt","modules":[{"name":"blob.txt","content_type":"text/plain","content_base64":"////!"}]}}`;
      vi.stubGlobal("fetch", vi.fn(async () => new Response(badAfterBinJson, { status: 200, headers: { "content-type": "application/json" } })));
      const badAfterBinResp = await prodClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
        path: { account_id: "0123456789abcdef0123456789abcdef", worker_id: "W-1", version_id: "ver-p77-badb64" },
        query: { include: "modules" },
      });
      const badAfterBinObj = badAfterBinResp.data as { result: { main_module: string; modules: readonly unknown[] } };
      expect(() => parseVersionModulesContent({
        scriptName: "edge",
        versionId: "ver-p77-badb64",
        mainModule: badAfterBinObj.result.main_module,
        modules: badAfterBinObj.result.modules,
        omittedPrefix: prodCompact.omittedPrefix,
      })).toThrow(/invalid base64/i);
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

    // Pass 49 Finding 3: text/javascript+module round-trips cleanly across download, version modules, inference, and upload.
    expect(ALLOWED_WORKER_UPLOAD_MODULE_MEDIA_TYPES.has("text/javascript+module")).toBe(true);
    expect(inferModuleContentType({ filename: "index.mjs", contentType: "text/javascript+module" })).toBe(
      "text/javascript+module",
    );
    const rawTextJsMod = new TextEncoder().encode("export default { fetch() { return new Response('ok'); } };");
    const parsedDownload = await parseWorkerScriptContent("edge", "text/javascript+module; charset=utf-8", rawTextJsMod, 200);
    expect(parsedDownload.modules[0]).toMatchObject({
      filename: "edge.js",
      contentType: "text/javascript+module",
      isBinary: false,
      content: "export default { fetch() { return new Response('ok'); } };",
    });
    const parsedVersion = parseVersionModulesContent({
      scriptName: "edge",
      versionId: "ver-text-esm",
      mainModule: "index.mjs",
      modules: [
        {
          name: "index.mjs",
          content_type: "text/javascript+module",
          content_base64: uint8ArrayToBase64(rawTextJsMod),
        },
      ],
    });
    expect(parsedVersion.modules[0]).toMatchObject({
      filename: "index.mjs",
      contentType: "text/javascript+module",
      isBinary: false,
    });
    let roundTripModuleType: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const form = await req.formData();
        const modPart = form.get("index.mjs");
        roundTripModuleType = modPart instanceof Blob ? modPart.type : null;
        return cfOkJson({ id: "00000001-0001-4000-8000-000000000124" });
      }),
    );
    const roundTripRes = await cfApiFetch("tok", "POST", VERSIONS_PATH, {
      body: () =>
        buildWorkerVersionUploadBody({
          metadata: { main_module: "index.mjs" },
          modules: [
            {
              filename: "index.mjs",
              contentType: "text/javascript+module",
              bytes: rawTextJsMod,
            },
          ],
        }),
    });
    expect(roundTripRes).toEqual({ id: "00000001-0001-4000-8000-000000000124" });
    expect(roundTripModuleType).toBe("text/javascript+module");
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

    // Malformed version and legacy-version UUID subresource IDs are rejected before contacting Cloudflare.
    const rejectFetch = vi.fn();
    vi.stubGlobal("fetch", rejectFetch);
    expect(
      await probeCloudflareSubresourceAccess("tok", `account/${TEST_ACCT}/worker/${TEST_WORKER_ID}/version/not-a-uuid`),
    ).toBe(false);
    expect(
      await probeCloudflareSubresourceAccess("tok", `account/${TEST_ACCT}/worker/${TEST_WORKER_ID}/legacy-version/not-a-uuid`),
    ).toBe(false);
    expect(rejectFetch).not.toHaveBeenCalled();

    // 0. Pinned modern /version/<uuid> metadata and content subresource IDs verify the exact UUID without cross-version fallback.
    const histMetaSub = `account/${TEST_ACCT}/worker/${TEST_WORKER_ID}/version/${versionId}`;
    const histContentSub = `account/${TEST_ACCT}/worker-content/${TEST_WORKER_ID}/version/${versionId}`;
    expect(await probeCloudflareSubresourceAccess("tok", histContentSub, { grantedScopes: ["workers-scripts.metadata_read"] })).toBe(false);
    expect(rejectFetch).not.toHaveBeenCalled();
    const seenHistUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        seenHistUrls.push(url);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}/versions/${versionId}`)) return cfOkJson({ id: versionId, number: 1 });
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}/versions/${versionId}?include=modules`)) {
          return cfOkJson({
            id: versionId,
            main_module: "index.js",
            modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: Buffer.from("export default {};").toString("base64") }],
          });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", histMetaSub)).toBe(true);
    expect(await probeCloudflareSubresourceAccess("tok", histContentSub, { grantedScopes: ["workers-scripts.content_read"] })).toBe(true);
    expect(seenHistUrls.some((u) => u.endsWith(`/versions/${versionId}`))).toBe(true);
    expect(seenHistUrls.some((u) => u.endsWith(`/versions/${versionId}?include=modules`))).toBe(true);
    // Explicit 404 on a pinned modern UUID returns false without falling back to /versions/latest or /versions; 403 also fails closed.
    const seenPinned404Urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        seenPinned404Urls.push(url);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        if (url.includes(`/versions/${versionId}`)) {
          return Response.json({ success: false, errors: [{ code: 10007, message: "Version not found" }], messages: [] }, { status: 404 });
        }
        if (url.endsWith(`/versions/latest`)) return cfOkJson({ id: "00000002-0002-4000-8000-000000000002", number: 2 });
        if (url.endsWith(`/versions/latest?include=modules`)) {
          return cfOkJson({
            id: "00000002-0002-4000-8000-000000000002",
            main_module: "index.js",
            modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: Buffer.from("export default {};").toString("base64") }],
          });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", histMetaSub)).toBe(false);
    expect(await probeCloudflareSubresourceAccess("tok", histContentSub, { grantedScopes: ["workers-scripts.content_read"] })).toBe(false);
    expect(seenPinned404Urls.some((u) => u.includes("/versions/latest"))).toBe(false);
    expect(seenPinned404Urls.some((u) => u.includes("/versions?"))).toBe(false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        if (url.includes(`/versions/${versionId}`)) {
          return Response.json({ success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] }, { status: 403 });
        }
        throw new Error(`Unexpected fallback URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", histMetaSub)).toBe(false);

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

    // 2b. Modern worker-version probe falls back to versions list when /versions/latest returns 404.
    // Empty versions list passes worker-versions, but worker-version requires a successful detail probe.
    const emptyVersionsListSub = `account/${TEST_ACCT}/worker-versions/${TEST_WORKER_ID}`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}/versions/latest`)) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "Not found" }], messages: [] },
            { status: 404 },
          );
        }
        if (url.includes(`/workers/workers/${TEST_WORKER_ID}/versions?`)) {
          return cfOkJson([]);
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", emptyVersionsListSub)).toBe(true);
    expect(await probeCloudflareSubresourceAccess("tok", versionSub)).toBe(false);

    // When /versions/latest returns 404 and the list has a version, worker-version probes that version's detail endpoint.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}/versions/latest`)) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "Not found" }], messages: [] },
            { status: 404 },
          );
        }
        if (url.includes(`/workers/workers/${TEST_WORKER_ID}/versions?`)) {
          return cfOkJson([{ id: versionId, number: 1 }]);
        }
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}/versions/${versionId}`)) {
          return cfOkJson({ id: versionId, number: 1 });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", versionSub)).toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}/versions/latest`)) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "Not found" }], messages: [] },
            { status: 404 },
          );
        }
        if (url.includes(`/workers/workers/${TEST_WORKER_ID}/versions?`)) {
          return Response.json(
            { success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] },
            { status: 403 },
          );
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", versionSub)).toBe(false);

    // 2c. Modern worker-versions list probe checks GET /workers/workers/{worker_id}/versions?page=1&per_page=1 directly
    // without touching /versions/latest or /versions/{version_id} (Pass 108 Finding 1).
    const versionsListSub = `account/${TEST_ACCT}/worker-versions/${TEST_WORKER_ID}`;
    const seenListUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        seenListUrls.push(url);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        if (url.includes(`/workers/workers/${TEST_WORKER_ID}/versions?`)) {
          return cfOkJson([{ id: versionId, number: 1 }]);
        }
        if (url.includes(`/workers/workers/${TEST_WORKER_ID}/versions/`)) {
          return Response.json(
            { success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] },
            { status: 403 },
          );
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", versionsListSub)).toBe(true);
    expect(seenListUrls.some((u) => u.includes(`/workers/workers/${TEST_WORKER_ID}/versions?`))).toBe(true);
    expect(seenListUrls.some((u) => u.includes("/versions/latest"))).toBe(false);
    // Same token is denied on version detail subresource because /versions/latest returns 403.
    expect(await probeCloudflareSubresourceAccess("tok", versionSub)).toBe(false);

    // 403 on modern versions list denies worker-versions probe; malformed payload throws indeterminate.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        if (url.includes(`/workers/workers/${TEST_WORKER_ID}/versions?`)) {
          return Response.json(
            { success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] },
            { status: 403 },
          );
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", versionsListSub)).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(`/workers/workers/${TEST_WORKER_ID}`)) {
          return cfOkJson({ id: TEST_WORKER_ID, name: "billing-worker" });
        }
        if (url.includes(`/workers/workers/${TEST_WORKER_ID}/versions?`)) {
          return cfOkJson({ notAnArray: true });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    await expect(probeCloudflareSubresourceAccess("tok", versionsListSub)).rejects.toThrow(
      /Indeterminate Cloudflare observer probe error \(worker-versions/,
    );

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

    // 4b. Historical legacy-version/<uuid> falls back to a live version UUID of the same pinned Worker on 404,
    //     while legacy-version-exact/<uuid> fails closed on 404 without calling listVersions.
    const liveVersionId = "00000002-0002-4000-8000-000000000002";
    const legacy404Urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        legacy404Urls.push(url);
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
          return cfOkJson({
            id: liveVersionId,
            number: 2,
            main_module: "index.js",
            modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
          });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );
    expect(await probeCloudflareSubresourceAccess("tok", legacyVersionSub)).toBe(true);
    expect(
      await probeCloudflareSubresourceAccess(
        "tok",
        `account/${TEST_ACCT}/worker-content/${TEST_WORKER_ID}/legacy-version/${versionId}`,
        { grantedScopes: ["workers-scripts.content_read"] },
      ),
    ).toBe(true);
    expect(legacy404Urls.some((u) => u.includes("/workers/scripts/billing-worker/versions?"))).toBe(true);
    expect(legacy404Urls.some((u) => u.includes(liveVersionId))).toBe(true);

    legacy404Urls.length = 0;
    expect(
      await probeCloudflareSubresourceAccess(
        "tok",
        `account/${TEST_ACCT}/worker/${TEST_WORKER_ID}/legacy-version-exact/${versionId}`,
      ),
    ).toBe(false);
    expect(
      await probeCloudflareSubresourceAccess(
        "tok",
        `account/${TEST_ACCT}/worker-content/${TEST_WORKER_ID}/legacy-version-exact/${versionId}`,
        { grantedScopes: ["workers-scripts.content_read"] },
      ),
    ).toBe(false);
    expect(legacy404Urls.some((u) => u.includes("/workers/scripts/billing-worker/versions?"))).toBe(false);
    expect(legacy404Urls.some((u) => u.includes(liveVersionId))).toBe(false);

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

  it("fetchPaginatedPageWithBackoff halves per_page on body_too_large and stitches exact logical pages", async () => {
    const tooLargeErr = new CloudflareResponseBodyReadError(200, "GET", "/versions", "response exceeded cap", "body_too_large");
    const tooLarge = () => tooLargeErr;
    const allItems = Array.from({ length: 22 }, (_, i) => ({ id: `v-${i + 1}` }));

    // 1. No backoff: single call returns items as-is when totalPages confirms end
    const singleCalls: Array<{ page: number; perPage: number }> = [];
    const singleRes = await fetchPaginatedPageWithBackoff(async (page, perPage) => {
      singleCalls.push({ page, perPage });
      return { items: allItems.slice(0, 5), perPage, totalPages: 1 };
    }, { page: 1, perPage: 20, getId: (i) => i.id });
    expect(singleRes).toEqual(allItems.slice(0, 5));
    expect(singleCalls).toEqual([{ page: 1, perPage: 20 }]);

    // 2. Page 1 backoff (20 -> 10 -> 5) stitches all 14 items across 3 sub-pages
    const p1Items = allItems.slice(0, 14);
    const p1Calls: Array<{ page: number; perPage: number }> = [];
    const p1Res = await fetchPaginatedPageWithBackoff(async (page, perPage) => {
      p1Calls.push({ page, perPage });
      if (perPage > 5) throw tooLarge();
      const start = (page - 1) * perPage;
      return { items: p1Items.slice(start, start + perPage), perPage, totalCount: p1Items.length };
    }, { page: 1, perPage: 20, getId: (i) => i.id });
    expect(p1Res).toEqual(p1Items);
    expect(p1Calls).toEqual([
      { page: 1, perPage: 20 }, { page: 1, perPage: 10 }, { page: 1, perPage: 5 },
      { page: 2, perPage: 5 }, { page: 3, perPage: 5 },
    ]);

    // 3. Non-divisible page 2 (page=2, perPage=9 -> indices 9..17) backs off 9 -> 4 and skips leading overlap
    const p2Calls: Array<{ page: number; perPage: number }> = [];
    const p2Res = await fetchPaginatedPageWithBackoff(async (page, perPage) => {
      p2Calls.push({ page, perPage });
      if (perPage > 4) throw tooLarge();
      const start = (page - 1) * perPage;
      return { items: allItems.slice(start, start + perPage), perPage, totalCount: allItems.length };
    }, { page: 2, perPage: 9, getId: (i) => i.id });
    expect(p2Res).toEqual(allItems.slice(9, 18));
    expect(p2Calls).toEqual([
      { page: 2, perPage: 9 }, { page: 1, perPage: 4 }, { page: 2, perPage: 4 }, { page: 3, perPage: 4 }, { page: 4, perPage: 4 }, { page: 5, perPage: 4 },
    ]);

    // 4. Mid-page backoff: first sub-page fits, second sub-page hits body_too_large, halves per_page, and restarts from page 1
    const midCalls: Array<{ page: number; perPage: number }> = [];
    const midRes = await fetchPaginatedPageWithBackoff(async (page, perPage) => {
      midCalls.push({ page, perPage });
      if (perPage > 6) throw tooLarge();
      if (perPage > 3 && page >= 2) throw tooLarge();
      const start = (page - 1) * perPage;
      return { items: allItems.slice(start, start + perPage), perPage, totalCount: allItems.length };
    }, { page: 1, perPage: 12, getId: (i) => i.id });
    expect(midRes).toEqual(allItems.slice(0, 12));
    expect(midCalls).toEqual([
      { page: 1, perPage: 12 }, { page: 1, perPage: 6 }, { page: 2, perPage: 6 },
      { page: 1, perPage: 3 }, { page: 2, perPage: 3 }, { page: 3, perPage: 3 }, { page: 4, perPage: 3 },
    ]);

    // 5. perPage=1 still throwing body_too_large rethrows immediately
    await expect(fetchPaginatedPageWithBackoff(async () => { throw tooLarge(); }, { page: 1, perPage: 1 })).rejects.toThrow(/response exceeded cap/);

    // 6. Provider caps per_page below requested perPage without body_too_large: stitches logical pages with zero skipped entries
    const capCalls: Array<{ page: number; perPage: number }> = [];
    const capFetch = async (page: number, perPage: number) => {
      capCalls.push({ page, perPage });
      const eff = Math.min(perPage, 3);
      const start = (page - 1) * eff;
      return {
        items: allItems.slice(start, start + eff),
        perPage: eff,
        totalPages: Math.ceil(allItems.length / eff),
        totalCount: allItems.length,
      };
    };
    const capP1 = await fetchPaginatedPageWithBackoff(capFetch, { page: 1, perPage: 10, getId: (i) => i.id });
    const capP2 = await fetchPaginatedPageWithBackoff(capFetch, { page: 2, perPage: 10, getId: (i) => i.id });
    const capP3 = await fetchPaginatedPageWithBackoff(capFetch, { page: 3, perPage: 10, getId: (i) => i.id });
    expect(capP1).toEqual(allItems.slice(0, 10));
    expect(capP2).toEqual(allItems.slice(10, 20));
    expect(capP3).toEqual(allItems.slice(20, 22));

    // 7. Provider clamps per_page with omitted result_info.per_page (inferred from totalPages/totalCount)
    const inferredFetch = async (page: number, perPage: number) => {
      const eff = Math.min(perPage, 3);
      const start = (page - 1) * eff;
      return {
        items: allItems.slice(start, start + eff),
        totalPages: Math.ceil(allItems.length / eff),
      };
    };
    const infP1 = await fetchPaginatedPageWithBackoff(inferredFetch, { page: 1, perPage: 10, getId: (i) => i.id });
    const infP2 = await fetchPaginatedPageWithBackoff(inferredFetch, { page: 2, perPage: 10, getId: (i) => i.id });
    const infP3 = await fetchPaginatedPageWithBackoff(inferredFetch, { page: 3, perPage: 10, getId: (i) => i.id });
    const infP8 = await fetchPaginatedPageWithBackoff(inferredFetch, { page: 8, perPage: 10, getId: (i) => i.id });
    expect(infP1).toEqual(allItems.slice(0, 10));
    expect(infP2).toEqual(allItems.slice(10, 20));
    expect(infP3).toEqual(allItems.slice(20, 22));
    expect(infP8).toEqual([]);

    // 7b. Final-page hit with totalPages-only metadata (per_page and total_count omitted) probes page 1
    // so capped listings return [] past the end instead of repeating final-page items
    const tenItems = allItems.slice(0, 10);
    const cap4TotalPagesOnly = async (page: number, perPage: number) => {
      const eff = Math.min(perPage, 4);
      const start = (page - 1) * eff;
      return { items: tenItems.slice(start, start + eff), totalPages: Math.ceil(tenItems.length / eff) };
    };
    expect(await fetchPaginatedPageWithBackoff(cap4TotalPagesOnly, { page: 1, perPage: 10, getId: (i) => i.id })).toEqual(tenItems);
    expect(await fetchPaginatedPageWithBackoff(cap4TotalPagesOnly, { page: 2, perPage: 10, getId: (i) => i.id })).toEqual([]);
    expect(await fetchPaginatedPageWithBackoff(cap4TotalPagesOnly, { page: 3, perPage: 10, getId: (i) => i.id })).toEqual([]);
    // Uncapped final page with totalPages-only metadata still returns its items after confirming page 1
    const fourteenItems = allItems.slice(0, 14);
    const uncappedTotalPagesOnly = async (page: number, perPage: number) => {
      const start = (page - 1) * perPage;
      return { items: fourteenItems.slice(start, start + perPage), totalPages: Math.ceil(fourteenItems.length / perPage) };
    };
    expect(await fetchPaginatedPageWithBackoff(uncappedTotalPagesOnly, { page: 2, perPage: 10, getId: (i) => i.id })).toEqual(fourteenItems.slice(10, 14));
    // Contradictory empty page-1 probe fails closed (returns null)
    expect(
      await fetchPaginatedPageWithBackoff(
        async (page) => (page === 1 ? { items: [], totalPages: 3 } : { items: tenItems.slice(8, 10), totalPages: 3 }),
        { page: 3, perPage: 10, getId: (i) => i.id },
      ),
    ).toBeNull();
    // body_too_large on the page-1 probe backs off and completes the logical page
    const twelveItems = allItems.slice(0, 12);
    const probeTooLargeFetch = async (page: number, perPage: number) => {
      if (page === 1 && perPage > 5) throw tooLarge();
      const start = (page - 1) * perPage;
      return { items: twelveItems.slice(start, start + perPage), totalPages: Math.ceil(twelveItems.length / perPage) };
    };
    expect(await fetchPaginatedPageWithBackoff(probeTooLargeFetch, { page: 2, perPage: 10, getId: (i) => i.id })).toEqual(twelveItems.slice(10, 12));
    // totalCount-only metadata (per_page and total_pages omitted) also probes page 1 so pages past end return []
    const cap4TotalCountOnly = async (page: number, perPage: number) => {
      const eff = Math.min(perPage, 4);
      const start = (page - 1) * eff;
      return { items: tenItems.slice(start, start + eff), totalCount: tenItems.length };
    };
    expect(await fetchPaginatedPageWithBackoff(cap4TotalCountOnly, { page: 3, perPage: 10, getId: (i) => i.id })).toEqual([]);
    // Completely omitted result_info completes sequentially across page 1, short page 2, and empty page 3
    let noMetaCalls = 0;
    const noMetaFetch = async (page: number, perPage: number) => {
      noMetaCalls += 1;
      const start = (page - 1) * perPage;
      return { items: allItems.slice(0, 3).slice(start, start + perPage) };
    };
    expect(await fetchPaginatedPageWithBackoff(noMetaFetch, { page: 2, perPage: 2, getId: (i) => i.id })).toEqual(allItems.slice(2, 3));
    expect(noMetaCalls).toBe(3);

    // 8. Contradictory empty page (empty items while totalCount/totalPages claims more items) returns null
    await expect(
      fetchPaginatedPageWithBackoff(async () => ({ items: [], totalCount: 5, totalPages: 1, perPage: 20 }), {
        page: 1,
        perPage: 20,
      }),
    ).resolves.toBeNull();
    await expect(
      fetchPaginatedPageWithBackoff(async () => ({ items: [], totalPages: 2 }), { page: 1, perPage: 1 }),
    ).resolves.toBeNull();
    await expect(
      fetchPaginatedPageWithBackoff(async () => ({ items: [], totalCount: 25, totalPages: 2, perPage: 20 }), {
        page: 2,
        perPage: 20,
      }),
    ).resolves.toBeNull();
    // Legitimately empty or past-end pages still return []
    await expect(
      fetchPaginatedPageWithBackoff(async () => ({ items: [], totalCount: 0, totalPages: 0, perPage: 20 }), {
        page: 1,
        perPage: 20,
      }),
    ).resolves.toEqual([]);
    await expect(
      fetchPaginatedPageWithBackoff(
        async (page) => ({ items: page <= 2 ? allItems.slice((page - 1) * 10, page * 10) : [], totalCount: 20, totalPages: 2, perPage: 10 }),
        { page: 3, perPage: 10 },
      ),
    ).resolves.toEqual([]);

    // 9. Exhausting the stitching request budget throws instead of returning a truncated page
    const onePerPage = async (page: number) => ({
      items: [{ id: `item-${page}` }],
      totalCount: 1000,
      totalPages: 1000,
      perPage: 1,
    });
    await expect(
      fetchPaginatedPageWithBackoff(onePerPage, { page: 1, perPage: 300, getId: (i) => i.id }),
    ).rejects.toThrow(/exhausted.*budget/i);
    await expect(
      fetchPaginatedPageWithBackoff(onePerPage, { page: 2, perPage: 300, getId: (i) => i.id }),
    ).rejects.toThrow(/exhausted.*budget/i);

    // 10. Short non-final pages continue stitching instead of silently truncating
    const shortMidPages = [allItems.slice(0, 8), allItems.slice(8, 14), allItems.slice(14, 22)];
    const shortMidCalls: Array<{ page: number; perPage: number }> = [];
    const shortMidFetch = async (page: number, perPage: number) => {
      shortMidCalls.push({ page, perPage });
      return { items: shortMidPages[page - 1] ?? [], perPage: 8, totalCount: 22, totalPages: 3 };
    };
    const shortMidRes = await fetchPaginatedPageWithBackoff(shortMidFetch, { page: 1, perPage: 20, getId: (i) => i.id });
    expect(shortMidRes).toEqual(allItems.slice(0, 20));
    expect(shortMidCalls).toEqual([{ page: 1, perPage: 20 }, { page: 2, perPage: 20 }, { page: 3, perPage: 20 }]);

    // 10b. Multiple consecutive short non-final pages continue until totalPages reached (no premature pos >= targetEnd stop)
    const multiShortPages = [allItems.slice(0, 8), allItems.slice(8, 10), allItems.slice(10, 12), allItems.slice(12, 14)];
    const multiShortRes = await fetchPaginatedPageWithBackoff(
      async (page) => ({ items: multiShortPages[page - 1] ?? [], perPage: 8, totalCount: 14, totalPages: 4 }),
      { page: 1, perPage: 20, getId: (i) => i.id },
    );
    expect(multiShortRes).toEqual(allItems.slice(0, 14));

    // 10c. Omitted per_page with short non-final page 2 preserves page-1 inferred perPage instead of shrinking and skipping items
    const omittedPerPageShort = await fetchPaginatedPageWithBackoff(
      async (page) => ({ items: shortMidPages[page - 1] ?? [], totalCount: 22, totalPages: 3 }),
      { page: 1, perPage: 20, getId: (i) => i.id },
    );
    expect(omittedPerPageShort).toEqual(allItems.slice(0, 20));

    // 10d. Unclamped short non-final page 1 (res.perPage === requested perPage) still stitches exact logical slice
    const unclampedShortPages = [allItems.slice(0, 8), allItems.slice(8, 22)];
    const unclampedShortRes = await fetchPaginatedPageWithBackoff(
      async (page) => ({ items: unclampedShortPages[page - 1] ?? [], perPage: 20, totalCount: 22, totalPages: 2 }),
      { page: 1, perPage: 20, getId: (i) => i.id },
    );
    expect(unclampedShortRes).toEqual(allItems.slice(0, 20));

    // 10e. totalCount-only (no totalPages) short non-final page continues and fails closed if stream ends short of totalCount
    const totalCountOnlyShort = await fetchPaginatedPageWithBackoff(
      async (page) => ({ items: shortMidPages[page - 1] ?? [], perPage: 8, totalCount: 22 }),
      { page: 1, perPage: 20, getId: (i) => i.id },
    );
    expect(totalCountOnlyShort).toEqual(allItems.slice(0, 20));
    await expect(
      fetchPaginatedPageWithBackoff(
        async (page) => ({ items: [allItems.slice(0, 8), allItems.slice(8, 14), allItems.slice(14, 18)][page - 1] ?? [], perPage: 8, totalCount: 19 }),
        { page: 1, perPage: 20, getId: (i) => i.id },
      ),
    ).resolves.toBeNull();

    // 10f. Consecutive logical pages across short upstream pages use consistent actual offsets (no overlap or gaps)
    const page2ShortItems = Array.from({ length: 26 }, (_, i) => ({ id: `p2-${i + 1}` }));
    const page2ShortPages = [page2ShortItems.slice(0, 8), page2ShortItems.slice(8, 16), page2ShortItems.slice(16, 18), page2ShortItems.slice(18, 26)];
    const page2ShortFetch = async (page: number) => ({ items: page2ShortPages[page - 1] ?? [], perPage: 8, totalCount: 26, totalPages: 4 });
    const page2ShortP1 = await fetchPaginatedPageWithBackoff(page2ShortFetch, { page: 1, perPage: 20, getId: (i) => i.id });
    const page2ShortP2 = await fetchPaginatedPageWithBackoff(page2ShortFetch, { page: 2, perPage: 20, getId: (i) => i.id });
    const page2ShortP3 = await fetchPaginatedPageWithBackoff(page2ShortFetch, { page: 3, perPage: 20, getId: (i) => i.id });
    expect(page2ShortP1).toEqual(page2ShortItems.slice(0, 20));
    expect(page2ShortP2).toEqual(page2ShortItems.slice(20, 26));
    expect(page2ShortP3).toEqual([]);
    expect([...(page2ShortP1 ?? []), ...(page2ShortP2 ?? [])]).toEqual(page2ShortItems);

    // 10g. Early short page (page 1 short) also yields non-overlapping consecutive pages (both clamped and unclamped)
    const earlyShortPages = [page2ShortItems.slice(0, 6), page2ShortItems.slice(6, 14), page2ShortItems.slice(14, 22), page2ShortItems.slice(22, 26)];
    const earlyShortFetch = async (page: number) => ({ items: earlyShortPages[page - 1] ?? [], perPage: 8, totalCount: 26, totalPages: 4 });
    const earlyP1 = await fetchPaginatedPageWithBackoff(earlyShortFetch, { page: 1, perPage: 20, getId: (i) => i.id });
    const earlyP2 = await fetchPaginatedPageWithBackoff(earlyShortFetch, { page: 2, perPage: 20, getId: (i) => i.id });
    expect(earlyP1).toEqual(page2ShortItems.slice(0, 20));
    expect(earlyP2).toEqual(page2ShortItems.slice(20, 26));
    expect([...(earlyP1 ?? []), ...(earlyP2 ?? [])]).toEqual(page2ShortItems);

    const unclampedP2 = await fetchPaginatedPageWithBackoff(
      async (page) => ({ items: unclampedShortPages[page - 1] ?? [], perPage: 20, totalCount: 22, totalPages: 2 }),
      { page: 2, perPage: 20, getId: (i) => i.id },
    );
    expect(unclampedP2).toEqual(allItems.slice(20, 22));
    expect([...(unclampedShortRes ?? []), ...(unclampedP2 ?? [])]).toEqual(allItems);

    // 10h. Consecutive pages with omitted per_page across short non-final pages also have zero overlap
    const omittedShortP2 = await fetchPaginatedPageWithBackoff(
      async (page) => ({ items: page2ShortPages[page - 1] ?? [], totalCount: 26, totalPages: 4 }),
      { page: 2, perPage: 20, getId: (i) => i.id },
    );
    expect(omittedShortP2).toEqual(page2ShortItems.slice(20, 26));
    const omittedEarlyFetch = async (page: number) => ({ items: earlyShortPages[page - 1] ?? [], totalCount: 26, totalPages: 4 });
    const omittedEarlyP1 = await fetchPaginatedPageWithBackoff(omittedEarlyFetch, { page: 1, perPage: 20, getId: (i) => i.id });
    const omittedEarlyP2 = await fetchPaginatedPageWithBackoff(omittedEarlyFetch, { page: 2, perPage: 20, getId: (i) => i.id });
    expect(omittedEarlyP1).toEqual(page2ShortItems.slice(0, 20));
    expect(omittedEarlyP2).toEqual(page2ShortItems.slice(20, 26));
    expect([...(omittedEarlyP1 ?? []), ...(omittedEarlyP2 ?? [])]).toEqual(page2ShortItems);

    // 10i. Short page 1 followed by full pages ([8, 20, 20], total_pages: 3, total_count: 48):
    // Consistent logical slicing (1-20, 21-40, 41-48, []) whether result_info is present on all pages, page 1 only, pages 2-3 only, or omitted
    const fortyEightItems = Array.from({ length: 48 }, (_, i) => ({ id: `f48-${i + 1}` }));
    const shortFirstFullNext = [fortyEightItems.slice(0, 8), fortyEightItems.slice(8, 28), fortyEightItems.slice(28, 48)];
    const shortFirstCalls: Array<{ page: number; perPage: number }> = [];
    const shortFirstFetch = async (page: number, perPage: number) => {
      shortFirstCalls.push({ page, perPage });
      return { items: shortFirstFullNext[page - 1] ?? [], perPage: 20, totalPages: 3, totalCount: 48 };
    };
    const f48P1 = await fetchPaginatedPageWithBackoff(shortFirstFetch, { page: 1, perPage: 20, getId: (i) => i.id });
    expect(f48P1).toEqual(fortyEightItems.slice(0, 20));
    expect(shortFirstCalls).toEqual([{ page: 1, perPage: 20 }, { page: 2, perPage: 20 }]);
    shortFirstCalls.length = 0;
    const f48P2 = await fetchPaginatedPageWithBackoff(shortFirstFetch, { page: 2, perPage: 20, getId: (i) => i.id });
    expect(f48P2).toEqual(fortyEightItems.slice(20, 40));
    expect(shortFirstCalls).toEqual([{ page: 2, perPage: 20 }, { page: 1, perPage: 20 }, { page: 3, perPage: 20 }]);
    shortFirstCalls.length = 0;
    const f48P3 = await fetchPaginatedPageWithBackoff(shortFirstFetch, { page: 3, perPage: 20, getId: (i) => i.id });
    expect(f48P3).toEqual(fortyEightItems.slice(40, 48));
    expect(shortFirstCalls).toEqual([{ page: 3, perPage: 20 }, { page: 1, perPage: 20 }, { page: 2, perPage: 20 }]);
    expect([...(f48P1 ?? []), ...(f48P2 ?? []), ...(f48P3 ?? [])]).toEqual(fortyEightItems);
    shortFirstCalls.length = 0;
    const f48P4 = await fetchPaginatedPageWithBackoff(shortFirstFetch, { page: 4, perPage: 20, getId: (i) => i.id });
    expect(f48P4).toEqual([]);
    expect(shortFirstCalls).toEqual([{ page: 4, perPage: 20 }]);

    // Mixed metadata: page 1 includes result_info (per_page: 20) while pages 2-3 omit result_info -> zero skipped items (Round 40)
    const mixedP1MetaFetch = async (page: number) =>
      page === 1
        ? { items: shortFirstFullNext[0]!, perPage: 20, totalPages: 3, totalCount: 48 }
        : { items: shortFirstFullNext[page - 1] ?? [] };
    const mp1 = await fetchPaginatedPageWithBackoff(mixedP1MetaFetch, { page: 1, perPage: 20, getId: (i) => i.id });
    const mp2 = await fetchPaginatedPageWithBackoff(mixedP1MetaFetch, { page: 2, perPage: 20, getId: (i) => i.id });
    const mp3 = await fetchPaginatedPageWithBackoff(mixedP1MetaFetch, { page: 3, perPage: 20, getId: (i) => i.id });
    const mp4 = await fetchPaginatedPageWithBackoff(mixedP1MetaFetch, { page: 4, perPage: 20, getId: (i) => i.id });
    expect(mp1).toEqual(fortyEightItems.slice(0, 20));
    expect(mp2).toEqual(fortyEightItems.slice(20, 40));
    expect(mp3).toEqual(fortyEightItems.slice(40, 48));
    expect(mp4).toEqual([]);
    expect([...(mp1 ?? []), ...(mp2 ?? []), ...(mp3 ?? [])]).toEqual(fortyEightItems);

    // Mixed metadata mirror: page 1 omits result_info while pages 2-3 include result_info -> zero duplicates/skips
    const mixedP2MetaFetch = async (page: number) =>
      page === 1
        ? { items: shortFirstFullNext[0]! }
        : { items: shortFirstFullNext[page - 1] ?? [], perPage: 20, totalPages: 3, totalCount: 48 };
    const m2p1 = await fetchPaginatedPageWithBackoff(mixedP2MetaFetch, { page: 1, perPage: 20, getId: (i) => i.id });
    const m2p2 = await fetchPaginatedPageWithBackoff(mixedP2MetaFetch, { page: 2, perPage: 20, getId: (i) => i.id });
    const m2p3 = await fetchPaginatedPageWithBackoff(mixedP2MetaFetch, { page: 3, perPage: 20, getId: (i) => i.id });
    expect([...(m2p1 ?? []), ...(m2p2 ?? []), ...(m2p3 ?? [])]).toEqual(fortyEightItems);

    // Proven final page (page === totalPages && targetStart + n === totalCount && n <= perPage) takes 1-call direct fast-path
    const exactFinalCalls: number[] = [];
    const exactFinal = await fetchPaginatedPageWithBackoff(
      async (page) => { exactFinalCalls.push(page); return { items: fortyEightItems.slice(40, 48), perPage: 20, totalPages: 3, totalCount: 48 }; },
      { page: 3, perPage: 20, getId: (i) => i.id },
    );
    expect(exactFinal).toEqual(fortyEightItems.slice(40, 48));
    expect(exactFinalCalls).toEqual([3]);

    // When upstream omits per_page on [8, 20, 20], every page walks sequentially from page 1 (1-20, 21-40, 41-48, []) with zero overlap/skip
    const omittedShortFirstFetch = async (page: number) => ({
      items: shortFirstFullNext[page - 1] ?? [],
      totalPages: 3,
      totalCount: 48,
    });
    const of48P1 = await fetchPaginatedPageWithBackoff(omittedShortFirstFetch, { page: 1, perPage: 20, getId: (i) => i.id });
    const of48P2 = await fetchPaginatedPageWithBackoff(omittedShortFirstFetch, { page: 2, perPage: 20, getId: (i) => i.id });
    const of48P3 = await fetchPaginatedPageWithBackoff(omittedShortFirstFetch, { page: 3, perPage: 20, getId: (i) => i.id });
    const of48P4 = await fetchPaginatedPageWithBackoff(omittedShortFirstFetch, { page: 4, perPage: 20, getId: (i) => i.id });
    expect(of48P1).toEqual(fortyEightItems.slice(0, 20));
    expect(of48P2).toEqual(fortyEightItems.slice(20, 40));
    expect(of48P3).toEqual(fortyEightItems.slice(40, 48));
    expect(of48P4).toEqual([]);
    expect([...(of48P1 ?? []), ...(of48P2 ?? []), ...(of48P3 ?? [])]).toEqual(fortyEightItems);

    // When upstream ignores per_page=20 and uses per_page=50 (35 items on page 1, empty page 2), requesting page 2 falls back to page 1 and slices 20..35
    const oversizedIgnoredItems = Array.from({ length: 35 }, (_, i) => ({ id: `ov50-${i + 1}` }));
    const oversizedIgnoredCalls: number[] = [];
    const oversizedIgnoredP2 = await fetchPaginatedPageWithBackoff(
      async (page) => {
        oversizedIgnoredCalls.push(page);
        return { items: page === 1 ? oversizedIgnoredItems : [], perPage: 50, totalPages: 1, totalCount: 35 };
      },
      { page: 2, perPage: 20, getId: (i) => i.id },
    );
    expect(oversizedIgnoredP2).toEqual(oversizedIgnoredItems.slice(20, 35));
    expect(oversizedIgnoredCalls).toEqual([2, 1]);

    // 10j. Clamped short non-final page omitting result_info persists earlier totalPages/totalCount bounds (Round 29)
    const twentyItems = Array.from({ length: 20 }, (_, i) => ({ id: `r29-${i + 1}` }));
    const r29Pages = [twentyItems.slice(0, 8), twentyItems.slice(8, 12), twentyItems.slice(12, 20)];
    const r29Res = await fetchPaginatedPageWithBackoff(
      async (page) =>
        page === 2
          ? { items: r29Pages[1]! }
          : { items: r29Pages[page - 1] ?? [], perPage: 8, totalPages: 3, totalCount: 20 },
      { page: 1, perPage: 20, getId: (i) => i.id },
    );
    expect(r29Res).toEqual(twentyItems);

    // Contradictory empty page 2 omitting result_info after page 1 announced totalPages: 3 fails closed
    await expect(
      fetchPaginatedPageWithBackoff(
        async (page) => (page === 1 ? { items: twentyItems.slice(0, 8), perPage: 8, totalPages: 3 } : { items: [] }),
        { page: 1, perPage: 20, getId: (i) => i.id },
      ),
    ).resolves.toBeNull();

    // Final page omitting totalCount after earlier totalCount: 25 is still checked for truncation
    await expect(
      fetchPaginatedPageWithBackoff(
        async (page) =>
          page === 1
            ? { items: twentyItems.slice(0, 8), perPage: 8, totalPages: 2, totalCount: 25 }
            : { items: twentyItems.slice(8, 15), perPage: 8, totalPages: 2 },
        { page: 1, perPage: 20, getId: (i) => i.id },
      ),
    ).resolves.toBeNull();

    // body_too_large restart resets knownTotalPages/knownTotalCount so halved perPage walk completes cleanly
    const twentyFourItems = Array.from({ length: 24 }, (_, i) => ({ id: `r29-btl-${i + 1}` }));
    const btlRes = await fetchPaginatedPageWithBackoff(
      async (page, perPage) => {
        if (perPage === 20) {
          if (page === 1) return { items: twentyFourItems.slice(0, 8), perPage: 8, totalPages: 3, totalCount: 24 };
          throw tooLargeErr;
        }
        const start = (page - 1) * perPage;
        const slice = twentyFourItems.slice(start, start + perPage);
        return page === 2 ? { items: slice } : { items: slice, perPage, totalPages: 3, totalCount: 24 };
      },
      { page: 1, perPage: 20, getId: (i) => i.id },
    );
    expect(btlRes).toEqual(twentyFourItems.slice(0, 20));

    // Short first page without result_info continues onto subsequent pages until an empty page rather than truncating early
    const shortNoInfoPages = [allItems.slice(0, 5), allItems.slice(5, 9), []];
    const shortNoInfoCalls: Array<{ page: number; perPage: number }> = [];
    const shortNoInfoRes = await fetchPaginatedPageWithBackoff(
      async (page, perPage) => {
        shortNoInfoCalls.push({ page, perPage });
        return { items: shortNoInfoPages[page - 1] ?? [] };
      },
      { page: 1, perPage: 20, getId: (i) => i.id },
    );
    expect(shortNoInfoRes).toEqual(allItems.slice(0, 9));
    expect(shortNoInfoCalls).toEqual([
      { page: 1, perPage: 20 },
      { page: 2, perPage: 20 },
      { page: 3, perPage: 20 },
    ]);

    // Logical page 2 across short pages without result_info collects remaining items without stopping on short page 1
    const shortNoInfoP2Pages = [allItems.slice(0, 4), allItems.slice(4, 9), allItems.slice(9, 12), []];
    const shortNoInfoP2 = await fetchPaginatedPageWithBackoff(
      async (page) => ({ items: shortNoInfoP2Pages[page - 1] ?? [] }),
      { page: 2, perPage: 8, getId: (i) => i.id },
    );
    expect(shortNoInfoP2).toEqual(allItems.slice(8, 12));

    // Repeated short page without result_info fails closed via duplicate/no-progress check
    await expect(
      fetchPaginatedPageWithBackoff(
        async () => ({ items: allItems.slice(0, 5) }),
        { page: 1, perPage: 20, getId: (i) => i.id },
      ),
    ).resolves.toBeNull();

    // 11. Direct provider-page reads avoid O(page) scans when pagination metadata confirms requested size & completeness
    // 11a. Deep page 40 of 40 (perPage: 20, totalCount: 800, totalPages: 40) completes in 1 call
    const deep40Calls: Array<{ page: number; perPage: number }> = [];
    const deep40 = await fetchPaginatedPageWithBackoff(
      async (page, perPage) => {
        deep40Calls.push({ page, perPage });
        const start = (page - 1) * perPage;
        return { items: Array.from({ length: 20 }, (_, i) => ({ id: `d40-${start + i + 1}` })), perPage, totalCount: 800, totalPages: 40 };
      },
      { page: 40, perPage: 20, getId: (i) => i.id },
    );
    expect(deep40?.length).toBe(20);
    expect(deep40?.[0]?.id).toBe("d40-781");
    expect(deep40Calls).toEqual([{ page: 40, perPage: 20 }]);

    // 11b. Deep page 257 of 300 1-item pages completes in 1 call without hitting the 256-request stitching budget
    const deep257Calls: Array<{ page: number; perPage: number }> = [];
    const deep257 = await fetchPaginatedPageWithBackoff(
      async (page, perPage) => {
        deep257Calls.push({ page, perPage });
        return { items: [{ id: `d300-${page}` }], perPage: 1, totalCount: 300, totalPages: 300 };
      },
      { page: 257, perPage: 1, getId: (i) => i.id },
    );
    expect(deep257).toEqual([{ id: "d300-257" }]);
    expect(deep257Calls).toEqual([{ page: 257, perPage: 1 }]);

    // 11c. Past-end empty page returns [] in 1 call; contradictory empty page returns null in 1 call
    const pastEndCalls: number[] = [];
    await expect(
      fetchPaginatedPageWithBackoff<{ id: string }>(
        async (page) => { pastEndCalls.push(page); return { items: [], perPage: 20, totalCount: 800, totalPages: 40 }; },
        { page: 41, perPage: 20, getId: (i) => i.id },
      ),
    ).resolves.toEqual([]);
    expect(pastEndCalls).toEqual([41]);
    const contraDirectCalls: number[] = [];
    await expect(
      fetchPaginatedPageWithBackoff<{ id: string }>(
        async (page) => { contraDirectCalls.push(page); return { items: [], perPage: 20, totalCount: 800, totalPages: 40 }; },
        { page: 2, perPage: 20, getId: (i) => i.id },
      ),
    ).resolves.toBeNull();
    expect(contraDirectCalls).toEqual([2]);

    // 11d. Fallback to stitching on clamped perPage, omitted perPage, truncated non-final page, oversized/mismatched final page, and body_too_large on page > 1
    const clampedCalls: Array<{ page: number; perPage: number }> = [];
    const clampedDirect = await fetchPaginatedPageWithBackoff(
      async (page, perPage) => {
        clampedCalls.push({ page, perPage });
        const start = (page - 1) * 5;
        return { items: allItems.slice(start, start + 5), perPage: 5, totalCount: 22, totalPages: 5 };
      },
      { page: 2, perPage: 10, getId: (i) => i.id },
    );
    expect(clampedDirect).toEqual(allItems.slice(10, 20));
    expect(clampedCalls).toEqual([{ page: 2, perPage: 10 }, { page: 1, perPage: 10 }, { page: 3, perPage: 10 }, { page: 4, perPage: 10 }]);

    const omittedCalls: Array<{ page: number; perPage: number }> = [];
    const omittedDirect = await fetchPaginatedPageWithBackoff(
      async (page, perPage) => {
        omittedCalls.push({ page, perPage });
        const start = (page - 1) * 5;
        return { items: allItems.slice(start, start + 5), totalCount: 22, totalPages: 5 };
      },
      { page: 2, perPage: 10, getId: (i) => i.id },
    );
    expect(omittedDirect).toEqual(allItems.slice(10, 20));
    expect(omittedCalls).toEqual([{ page: 2, perPage: 10 }, { page: 1, perPage: 10 }, { page: 3, perPage: 10 }, { page: 4, perPage: 10 }]);

    const truncNonFinalPages = [allItems.slice(0, 10), allItems.slice(10, 16), allItems.slice(16, 22)];
    const truncCalls: number[] = [];
    const truncFetch = async (page: number) => {
      truncCalls.push(page);
      return { items: truncNonFinalPages[page - 1] ?? [], perPage: 10, totalCount: 22, totalPages: 3 };
    };
    const truncP1 = await fetchPaginatedPageWithBackoff(truncFetch, { page: 1, perPage: 10, getId: (i) => i.id });
    const truncP2 = await fetchPaginatedPageWithBackoff(truncFetch, { page: 2, perPage: 10, getId: (i) => i.id });
    const truncP3 = await fetchPaginatedPageWithBackoff(truncFetch, { page: 3, perPage: 10, getId: (i) => i.id });
    expect(truncP1).toEqual(allItems.slice(0, 10));
    expect(truncP2).toEqual(allItems.slice(10, 20));
    expect(truncP3).toEqual(allItems.slice(20, 22));
    expect([...(truncP1 ?? []), ...(truncP2 ?? []), ...(truncP3 ?? [])]).toEqual(allItems);
    expect(truncCalls).toEqual([1, 2, 1, 3, 3, 1, 2]);

    const mismatchedFinalPages = [allItems.slice(0, 6), allItems.slice(6, 15)];
    const mismatchedCalls: number[] = [];
    const mismatchedFetch = async (page: number) => {
      mismatchedCalls.push(page);
      return { items: mismatchedFinalPages[page - 1] ?? [], perPage: 10, totalCount: 15, totalPages: 2 };
    };
    const mismatchedP1 = await fetchPaginatedPageWithBackoff(mismatchedFetch, { page: 1, perPage: 10, getId: (i) => i.id });
    const mismatchedP2 = await fetchPaginatedPageWithBackoff(mismatchedFetch, { page: 2, perPage: 10, getId: (i) => i.id });
    expect(mismatchedP1).toEqual(allItems.slice(0, 10));
    expect(mismatchedP2).toEqual(allItems.slice(10, 15));
    expect([...(mismatchedP1 ?? []), ...(mismatchedP2 ?? [])]).toEqual(allItems.slice(0, 15));
    expect(mismatchedCalls).toEqual([1, 2, 2, 1]);

    const btlDirectCalls: Array<{ page: number; perPage: number }> = [];
    const btlDirect = await fetchPaginatedPageWithBackoff(
      async (page, perPage) => {
        btlDirectCalls.push({ page, perPage });
        if (perPage > 5) throw tooLarge();
        const start = (page - 1) * perPage;
        return { items: allItems.slice(start, start + perPage), perPage, totalCount: 22, totalPages: Math.ceil(22 / perPage) };
      },
      { page: 2, perPage: 10, getId: (i) => i.id },
    );
    expect(btlDirect).toEqual(allItems.slice(10, 20));
    expect(btlDirectCalls).toEqual([
      { page: 2, perPage: 10 },
      { page: 1, perPage: 5 },
      { page: 2, perPage: 5 },
      { page: 3, perPage: 5 },
      { page: 4, perPage: 5 },
    ]);
  });
});
