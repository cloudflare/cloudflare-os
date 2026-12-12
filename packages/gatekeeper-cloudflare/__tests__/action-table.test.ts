import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionApplyError,
  ActionJournal,
  ActionOutcomeUnknownError,
} from "@gadgets/gatekeeper-kit/actions";
import { ActionFileStore, type ActionFileStorage } from "@gadgets/gatekeeper-kit/action-files";
import type { ActionDescription } from "@gadgets/workshop-shared/gatekeeper";
import {
  CloudflareAuthUnavailableError,
  MAX_VERSION_MODULES_RESPONSE_BYTES,
} from "../src/platform-api.js";
import { computeSnapshotDigest, type WorkerLiveSnapshot } from "../src/state-diff.js";
import {
  DELETE_WORKER_FORBIDDEN_MESSAGE,
  MAX_STORED_MODULE_TOTAL_BYTES,
  MAX_UPLOAD_TOTAL_BYTES,
  WORKER_ACTIONS,
  WORKER_ACTION_DEFINITIONS,
  WORKER_ACTION_POLICY,
  buildCloudflareResolvedEquivalentSnapshots,
  fetchTargetVersionConfig,
  formatBindingForApproval,
  normalizeDeployVersionInput,
  releaseUploadModules,
  requireBoundHost,
  validateUploadVersionInput,
  workerClient,
  type ProvisionalVersionRecord,
  type StoredWorkerModule,
  type WorkerActionHost,
  type WorkerTaggedAction,
} from "../src/worker-script-actions.js";
import WORKER_SCRIPT_TYPES_CODE from "../src/worker-script-types.txt";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const SCRIPT_NAME = "billing-worker";
const AUTHORITY = `user:cf-user-1:account:${ACCOUNT_ID}`;

function createMemoryStorage(): ActionFileStorage & { readonly raw: Map<string, unknown> } {
  const raw = new Map<string, unknown>();
  const kv = {
    get<T>(key: string): T | undefined {
      const value = raw.get(key);
      return value === undefined ? undefined : (structuredClone(value) as T);
    },
    put<T>(key: string, value: T): void {
      raw.set(key, structuredClone(value));
    },
    delete(key: string): void {
      raw.delete(key);
    },
    *list<T>(options: {
      prefix: string;
      startAfter?: string;
      end?: string;
      limit?: number;
    }): Iterable<[string, T]> {
      const keys = [...raw.keys()].toSorted();
      let count = 0;
      for (const key of keys) {
        if (!key.startsWith(options.prefix)) continue;
        if (options.startAfter !== undefined && key <= options.startAfter) continue;
        if (options.end !== undefined && key >= options.end) continue;
        yield [key, structuredClone(raw.get(key)) as T];
        count++;
        if (options.limit !== undefined && count >= options.limit) break;
      }
    },
  };
  return {
    raw,
    kv,
    transactionSync<T>(cb: () => T): T {
      const snapshot = new Map(raw);
      try {
        return cb();
      } catch (err) {
        raw.clear();
        for (const [k, v] of snapshot) raw.set(k, v);
        throw err;
      }
    },
  };
}

function createHarness(options?: {
  getToken?: WorkerActionHost["getToken"];
  authority?: string;
  scriptName?: string;
  workerId?: string;
}) {
  const storage = createMemoryStorage();
  const journal = new ActionJournal<WorkerTaggedAction>(storage.kv, {
    namespace: "WorkerScriptActions",
  });
  const files = new ActionFileStore(storage, {
    filePrefix: "WorkerFiles:",
    allocationPrefix: "WorkerFileAlloc:",
    maxFileBytes: MAX_UPLOAD_TOTAL_BYTES,
    maxTotalBytes: MAX_STORED_MODULE_TOTAL_BYTES,
  });
  let currentAuthority = options?.authority ?? AUTHORITY;
  const provisionalVersions = new Map<string, ProvisionalVersionRecord>();
  const pendingSecrets = new Map<string, string>();
  let secretSeq = 0;
  function stageSecret(text: string): { secretHandle: string; secretLength: number } {
    const secretHandle = `test-secret-${++secretSeq}`;
    pendingSecrets.set(secretHandle, text);
    return { secretHandle, secretLength: text.length };
  }
  const host: WorkerActionHost = {
    accountId: ACCOUNT_ID,
    scriptName: options?.scriptName ?? SCRIPT_NAME,
    ...(options?.workerId ? { workerId: options.workerId } : {}),
    files,
    getToken: options?.getToken ?? (async () => "oauth-token"),
    getAuthority: async () => currentAuthority,
    recordProvisionalVersion(id, rec) {
      provisionalVersions.set(id, rec);
    },
    getProvisionalVersion(id) {
      return provisionalVersions.get(id);
    },
    listResolvedProvisionalVersions() {
      const resolved = new Map<string, string>();
      for (const [id, rec] of provisionalVersions) {
        if (rec.status === "resolved" && rec.realVersionId) {
          resolved.set(id, rec.realVersionId);
        }
      }
      return resolved;
    },
    storePendingSecret(handle, value) {
      pendingSecrets.set(handle, value);
    },
    readPendingSecret(handle) {
      return pendingSecrets.get(handle);
    },
    deletePendingSecret(handle) {
      pendingSecrets.delete(handle);
    },
    prunePendingSecrets(referencedHandles) {
      for (const handle of pendingSecrets.keys()) {
        if (!referencedHandles.has(handle)) {
          pendingSecrets.delete(handle);
        }
      }
    },
  };
  const submitted: Array<{ id: number; description: ActionDescription }> = [];
  const queue = {
    submitAction: async (id: number, description: ActionDescription) => {
      submitted.push({ id, description });
    },
  };
  const bound = WORKER_ACTIONS.bind(journal, host);

  async function applyWithCleanup(id: number, generation = currentAuthority): Promise<void> {
    const record = journal.get(id);
    try {
      await bound.apply(id, { generation });
    } finally {
      const after = journal.get(id);
      if (record && (!after || after.state === "applied" || after.state === "failed")) {
        if (
          record.action.kind === "uploadVersion" ||
          record.action.kind === "uploadVersionConfig" ||
          record.action.kind === "uploadVersionAwaitDecision"
        ) {
          releaseUploadModules(record.action.payload, host);
        } else if (record.action.kind === "putSecret") {
          pendingSecrets.delete(record.action.payload.secretHandle);
        }
      }
    }
  }

  return {
    storage,
    journal,
    files,
    host,
    submitted,
    queue,
    bound,
    applyWithCleanup,
    pendingSecrets,
    stageSecret,
    setAuthority(next: string) {
      currentAuthority = next;
    },
  };
}

async function captureUploadPayload(
  files: ActionFileStore,
  code = "export default { fetch() { return new Response('ok'); } };",
) {
  const validated = validateUploadVersionInput({
    mainModule: "index.js",
    modules: [{ filename: "index.js", content: code }],
    keepBindings: true,
  });
  const storedModules: StoredWorkerModule[] = [];
  for (const mod of validated.modules) {
    const file = await files.capture(mod.bytes);
    storedModules.push({
      filename: mod.filename,
      file,
      ...(mod.preview !== undefined ? { preview: mod.preview } : {}),
    });
  }
  return {
    mainModule: validated.mainModule,
    modules: storedModules,
    keepBindings: validated.keepBindings,
  };
}

describe("CloudflareWorkerScriptGatekeeper action table & 3-outcome contract", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("matches the committed action-table.json snapshot", async () => {
    const rows = Object.entries(WORKER_ACTION_DEFINITIONS)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, definition]) =>
        JSON.stringify({
          name,
          tag: definition.kind.tag,
          autoApprovable: definition.autoApprovable,
          delivery: definition.delivery,
          claimBeforeApply: definition.claimBeforeApply === true,
          fence:
            WORKER_ACTION_POLICY.fenceOverrides?.[name as keyof typeof WORKER_ACTION_DEFINITIONS] ??
            WORKER_ACTION_POLICY.fence,
        }),
      );
    await expect(`[\n${rows.map((row) => `  ${row}`).join(",\n")}\n]\n`).toMatchFileSnapshot(
      "./action-table.json",
    );
  });

  it("keeps agent-facing worker-script-types.d.ts free of approval, simulation, and loose types", () => {
    expect(WORKER_SCRIPT_TYPES_CODE).not.toMatch(
      /\b(approval|approve|approver|manual review|human review|simulation|provisional)\b/i,
    );
    expect(WORKER_SCRIPT_TYPES_CODE).not.toMatch(/:\s*(any|unknown|never)\b/);
  });

  it("keeps uploadVersion pending and retains ActionFileStore blobs on pre-dispatch auth failure or 429, then releases blobs on terminal apply", async () => {
    let tokenAvailable = false;
    let rateLimited = true;
    const h = createHarness({
      getToken: async () => {
        if (!tokenAvailable) {
          throw new CloudflareAuthUnavailableError(
            "Cloudflare OAuth refresh temporarily unavailable",
          );
        }
        return "oauth-token-live";
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (
          init?.method ?? (input instanceof Request ? input.method : "GET")
        ).toUpperCase();
        if (url.endsWith(`/workers/scripts/${SCRIPT_NAME}/settings`)) {
          return Response.json({
            success: true,
            result: { compatibility_date: "2026-01-15", bindings: [] },
          });
        }
        if (url.endsWith(`/workers/scripts/${SCRIPT_NAME}/secrets`)) {
          return Response.json({ success: true, result: [] });
        }
        if (url.endsWith(`/workers/scripts/${SCRIPT_NAME}/subdomain`)) {
          return Response.json({
            success: true,
            result: { enabled: false, previews_enabled: false },
          });
        }
        if (url.endsWith(`/workers/workers/${SCRIPT_NAME}`) && method === "GET") {
          return Response.json({
            success: true,
            result: {
              id: SCRIPT_NAME,
              name: SCRIPT_NAME,
              subdomain: { enabled: false, previews_enabled: false },
            },
          });
        }
        if (url.endsWith(`/workers/scripts/${SCRIPT_NAME}/deployments`) && method === "GET") {
          return Response.json({
            success: true,
            result: {
              deployments: [{ id: "dep-1", versions: [{ version_id: "ver-000", percentage: 100 }] }],
            },
          });
        }
        if (url.includes(`/workers/scripts/${SCRIPT_NAME}/versions`) && method === "GET") {
          return Response.json({
            success: true,
            result: { items: [{ id: "ver-000", number: 1 }] },
          });
        }
        if (url.endsWith(`/workers/scripts/${SCRIPT_NAME}/versions`) && method === "POST") {
          if (rateLimited) {
            rateLimited = false;
            return Response.json(
              { success: false, errors: [{ code: 971, message: "Rate limited" }] },
              { status: 429, headers: { "Retry-After": "2" } },
            );
          }
          return Response.json({ success: true, result: { id: "ver-100", number: 1 } });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const payload = await captureUploadPayload(h.files);
    const fileRef = payload.modules[0]!.file;
    const actionId = await h.bound.submit(h.queue, "uploadVersion", payload, {
      fence: { generation: AUTHORITY },
    });

    // 1. Pre-dispatch auth outage -> retryable Error, stays pending, module bytes retained.
    await expect(h.applyWithCleanup(actionId)).rejects.toBeInstanceOf(
      CloudflareAuthUnavailableError,
    );
    expect(h.journal.get(actionId)?.state).toBe("pending");
    expect((await h.files.read(fileRef)).byteLength).toBeGreaterThan(0);

    // 2. Post-auth HTTP 429 -> retryable Error, restored to pending, module bytes still retained.
    tokenAvailable = true;
    await expect(h.applyWithCleanup(actionId)).rejects.toThrow(/Rate limited|429/i);
    expect(h.journal.get(actionId)?.state).toBe("pending");
    expect((await h.files.read(fileRef)).byteLength).toBeGreaterThan(0);

    // 3. Retry succeeds -> applied and ActionFileStore chunks deleted.
    await h.applyWithCleanup(actionId);
    expect(h.journal.wasApplied(actionId)).toBe(true);
    await expect(h.files.read(fileRef)).rejects.toThrow();
  });

  it("classifies uploadVersion 400 as ActionApplyError (not-applied) and 502 as ActionOutcomeUnknownError (unknown, never replayed)", async () => {
    const h400 = createHarness();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (
          init?.method ?? (input instanceof Request ? input.method : "GET")
        ).toUpperCase();
        if (url.endsWith("/settings")) {
          return Response.json({
            success: true,
            result: { compatibility_date: "2026-01-15", bindings: [] },
          });
        }
        if (url.endsWith("/secrets")) {
          return Response.json({ success: true, result: [] });
        }
        if (url.endsWith("/subdomain")) {
          return Response.json({
            success: true,
            result: { enabled: false, previews_enabled: false },
          });
        }
        if (url.endsWith(`/workers/workers/${SCRIPT_NAME}`) && method === "GET") {
          return Response.json({
            success: true,
            result: {
              id: SCRIPT_NAME,
              name: SCRIPT_NAME,
              subdomain: { enabled: false, previews_enabled: false },
            },
          });
        }
        if (url.endsWith("/deployments") && method === "GET") {
          return Response.json({
            success: true,
            result: {
              deployments: [{ id: "dep-1", versions: [{ version_id: "ver-000", percentage: 100 }] }],
            },
          });
        }
        if (url.includes("/versions") && method === "GET") {
          return Response.json({
            success: true,
            result: { items: [{ id: "ver-000", number: 1 }] },
          });
        }
        return Response.json(
          { success: false, errors: [{ code: 10021, message: "Uncaught SyntaxError" }] },
          { status: 400 },
        );
      }),
    );

    const payload400 = await captureUploadPayload(h400.files, "invalid syntax {{{");
    const ref400 = payload400.modules[0]!.file;
    const id400 = await h400.bound.submit(h400.queue, "uploadVersion", payload400, {
      fence: { generation: AUTHORITY },
    });
    await expect(h400.applyWithCleanup(id400)).rejects.toBeInstanceOf(ActionApplyError);
    const failed400 = h400.journal.get(id400);
    expect(failed400?.state).toBe("failed");
    if (failed400?.state === "failed") {
      expect(failed400.outcome).toBeUndefined();
    }
    await expect(h400.files.read(ref400)).rejects.toThrow();

    // Post-dispatch 502 on non-idempotent POST -> ActionOutcomeUnknownError, outcome: "unknown".
    let postCalls = 0;
    const h502 = createHarness();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (
          init?.method ?? (input instanceof Request ? input.method : "GET")
        ).toUpperCase();
        if (url.endsWith("/settings")) {
          return Response.json({
            success: true,
            result: { compatibility_date: "2026-01-15", bindings: [] },
          });
        }
        if (url.endsWith("/secrets")) {
          return Response.json({ success: true, result: [] });
        }
        if (url.endsWith("/subdomain")) {
          return Response.json({
            success: true,
            result: { enabled: false, previews_enabled: false },
          });
        }
        if (url.endsWith(`/workers/workers/${SCRIPT_NAME}`) && method === "GET") {
          return Response.json({
            success: true,
            result: {
              id: SCRIPT_NAME,
              name: SCRIPT_NAME,
              subdomain: { enabled: false, previews_enabled: false },
            },
          });
        }
        if (url.endsWith("/deployments") && method === "GET") {
          return Response.json({
            success: true,
            result: {
              deployments: [{ id: "dep-1", versions: [{ version_id: "ver-000", percentage: 100 }] }],
            },
          });
        }
        if (url.includes("/versions") && method === "GET") {
          return Response.json({
            success: true,
            result: { items: [{ id: "ver-000", number: 1 }] },
          });
        }
        postCalls++;
        return new Response("Bad Gateway", { status: 502 });
      }),
    );

    const payload502 = await captureUploadPayload(h502.files);
    const ref502 = payload502.modules[0]!.file;
    const id502 = await h502.bound.submit(h502.queue, "uploadVersion", payload502, {
      fence: { generation: AUTHORITY },
    });
    await expect(h502.applyWithCleanup(id502)).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    const failed502 = h502.journal.get(id502);
    expect(failed502?.state).toBe("failed");
    if (failed502?.state === "failed") {
      expect(failed502.outcome).toBe("unknown");
    }
    await expect(h502.files.read(ref502)).rejects.toThrow();

    // Attempting to apply again refuses to re-dispatch the ambiguous mutation.
    await expect(h502.applyWithCleanup(id502)).rejects.toThrow();
    expect(postCalls).toBe(1);
  });
  it("keeps putSecret retryable on 429, deleteScript retryable on 403, and fails putSecret/deleteSecret 503 as ActionOutcomeUnknownError", async () => {
    let hasAdminPerm = false;
    let secretRateLimited = true;
    let putSecret503Calls = 0;
    let deleteSecret503Calls = 0;
    const h = createHarness({});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        if (req.url.endsWith("/secrets") && req.method === "PUT") {
          const body = (await req.clone().json()) as { name?: string };
          if (body.name === "AMBIGUOUS_SECRET") {
            putSecret503Calls++;
            return new Response("Service Unavailable", { status: 503 });
          }
          if (secretRateLimited) {
            secretRateLimited = false;
            return Response.json(
              { success: false, errors: [{ code: 10000, message: "Rate limit exceeded" }] },
              { status: 429 },
            );
          }
          return Response.json({
            success: true,
            result: { name: "API_TOKEN", type: "secret_text" },
          });
        }
        if (req.url.endsWith("/secrets/AMBIGUOUS_DEL") && req.method === "DELETE") {
          deleteSecret503Calls++;
          return new Response("Service Unavailable", { status: 503 });
        }
        if (req.url.endsWith(`/workers/scripts/${SCRIPT_NAME}`) && req.method === "DELETE") {
          if (!hasAdminPerm) {
            return Response.json(
              { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
              { status: 403 },
            );
          }
          return Response.json({ success: true, result: null });
        }
        throw new Error(`Unexpected fetch: ${req.method} ${req.url}`);
      }),
    );

    // putSecret: 429 stays pending so retry succeeds (unlike 5xx which is ambiguous).
    const secretId = await h.bound.submit(
      h.queue,
      "putSecret",
      { name: "API_TOKEN", ...h.stageSecret("super-secret") },
      { fence: { generation: AUTHORITY } },
    );
    const firstSecretErr = await h.bound.apply(secretId, { generation: AUTHORITY }).catch((e) => e);
    expect(firstSecretErr).toBeInstanceOf(Error);
    expect(firstSecretErr).not.toBeInstanceOf(ActionApplyError);
    expect(firstSecretErr).not.toBeInstanceOf(ActionOutcomeUnknownError);
    expect(h.journal.get(secretId)?.state).toBe("pending");

    await h.bound.apply(secretId, { generation: AUTHORITY });
    expect(h.journal.wasApplied(secretId)).toBe(true);

    // putSecret: 503 is ambiguous because PUT /secrets creates and deploys a new Worker version.
    const ambiguousPutId = await h.bound.submit(
      h.queue,
      "putSecret",
      { name: "AMBIGUOUS_SECRET", ...h.stageSecret("super-secret") },
      { fence: { generation: AUTHORITY } },
    );
    const put503Err = await h.bound
      .apply(ambiguousPutId, { generation: AUTHORITY })
      .catch((e) => e);
    expect(put503Err).toBeInstanceOf(ActionOutcomeUnknownError);
    expect(h.journal.get(ambiguousPutId)?.state).toBe("failed");
    await expect(h.bound.apply(ambiguousPutId, { generation: AUTHORITY })).rejects.toThrow();
    expect(putSecret503Calls).toBe(1);

    // deleteSecret: 503 is also ambiguous (creates and deploys a new Worker version).
    const ambiguousDelId = await h.bound.submit(
      h.queue,
      "deleteSecret",
      { name: "AMBIGUOUS_DEL" },
      { fence: { generation: AUTHORITY } },
    );
    const del503Err = await h.bound
      .apply(ambiguousDelId, { generation: AUTHORITY })
      .catch((e) => e);
    expect(del503Err).toBeInstanceOf(ActionOutcomeUnknownError);
    expect(h.journal.get(ambiguousDelId)?.state).toBe("failed");
    await expect(h.bound.apply(ambiguousDelId, { generation: AUTHORITY })).rejects.toThrow();
    expect(deleteSecret503Calls).toBe(1);

    // deleteScript: 403 surfaces Workers Admin guidance, stays pending, and succeeds after same-user OAuth elevation!
    const deleteId = await h.bound.submit(h.queue, "deleteScript", undefined, {
      fence: { generation: AUTHORITY },
    });
    await expect(h.bound.apply(deleteId, { generation: AUTHORITY })).rejects.toThrow(
      DELETE_WORKER_FORBIDDEN_MESSAGE,
    );
    expect(h.journal.get(deleteId)?.state).toBe("pending");

    hasAdminPerm = true;
    await h.bound.apply(deleteId, { generation: AUTHORITY });
    expect(h.journal.wasApplied(deleteId)).toBe(true);
  });
  it("rejects apply under a mismatched authority fence and sanitizes approval titles", async () => {
    const h = createHarness();
    const id = await h.bound.submit(
      h.queue,
      "putSecret",
      { name: "LINE_1\nLINE_2\r\n" + "X".repeat(220), ...h.stageSecret("secret-val") },
      { fence: { generation: AUTHORITY } },
    );

    const title = h.submitted[0]!.description.title;
    expect(title).not.toMatch(/[\r\n]/);
    expect(title.length).toBeLessThanOrEqual(200);

    // Different Cloudflare account owner -> fence refusal -> terminal failed (undispatched).
    await expect(
      h.bound.apply(id, { generation: `user:cf-user-other:account:${ACCOUNT_ID}` }),
    ).rejects.toThrow(/replaced/i);
    expect(h.journal.get(id)?.state).toBe("failed");
  });

  it("validates explicit non-secret WorkerBindingInput entries and rejects secret bindings or non-JSON values", async () => {
    expect(() =>
      validateUploadVersionInput({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default {};" }],
        bindings: [
          { name: "API_KEY", type: "secret_text", text: "super-secret" } as unknown as never,
        ],
      }),
    ).toThrow(/putSecret/);

    expect(() =>
      validateUploadVersionInput({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default {};" }],
        bindings: [{ name: "BAD_JSON", type: "json", json: Number.NaN }],
      }),
    ).toThrow(/cannot contain NaN or Infinity/);

    const validated = validateUploadVersionInput({
      mainModule: "index.js",
      modules: [{ filename: "index.js", content: "export default {};" }],
      bindings: [
        { name: "ENV_NAME", type: "plain_text", text: "staging" },
        { name: "CONFIG", type: "json", json: { retries: 3, flags: ["fast"] } },
        { name: "APP_KV", type: "kv_namespace", namespace_id: "kv-123" },
        { name: "APP_DB", type: "d1", id: "d1-456" },
        { name: "ASSETS_R2", type: "r2_bucket", bucket_name: "my-bucket", jurisdiction: "eu" },
      ],
    });
    expect(validated.bindings).toHaveLength(5);
  });

  it("falls back to POST /workers/workers/{worker_id}/versions for 0-version Workers and supports setSubdomain", async () => {
    const h = createHarness({ scriptName: "zero-ver-worker" });
    let workerVersionUploaded = false;
    let capturedVersionCreateBody: Record<string, unknown> | undefined;
    let capturedSubdomainBody: Record<string, unknown> | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        const method = req.method.toUpperCase();

        if (
          url.pathname.endsWith("/workers/scripts/zero-ver-worker/versions") &&
          method === "GET"
        ) {
          if (!workerVersionUploaded) {
            return Response.json(
              {
                success: false,
                errors: [{ code: 10007, message: "workers.api.error.script_not_found" }],
              },
              { status: 404 },
            );
          }
          return Response.json({
            success: true,
            result: { items: [{ id: "ver-zero-0001", number: 1 }] },
          });
        }
        if (
          url.pathname.endsWith("/workers/workers/zero-ver-worker/versions") &&
          method === "GET"
        ) {
          return Response.json({
            success: true,
            result: workerVersionUploaded ? [{ id: "ver-zero-0001", number: 1 }] : [],
          });
        }
        if (
          url.pathname.endsWith("/workers/scripts/zero-ver-worker/versions") &&
          method === "POST"
        ) {
          return Response.json(
            {
              success: false,
              errors: [{ code: 10007, message: "workers.api.error.script_not_found" }],
            },
            { status: 404 },
          );
        }
        if (
          url.pathname.endsWith("/workers/workers/zero-ver-worker/versions") &&
          method === "POST"
        ) {
          capturedVersionCreateBody = (await req.json()) as Record<string, unknown>;
          workerVersionUploaded = true;
          return Response.json({
            success: true,
            result: { id: "ver-zero-0001", number: 1 },
          });
        }
        if (
          url.pathname.endsWith("/workers/scripts/zero-ver-worker/settings") &&
          method === "GET"
        ) {
          if (!workerVersionUploaded) {
            return Response.json(
              { success: false, errors: [{ code: 10007, message: "not found" }] },
              { status: 404 },
            );
          }
          return Response.json({
            success: true,
            result: {
              compatibility_date: "2026-03-01",
              compatibility_flags: [],
              usage_model: "standard",
              bindings: [{ name: "ENV_NAME", type: "plain_text" }],
            },
          });
        }
        if (url.pathname.endsWith("/workers/scripts/zero-ver-worker/secrets") && method === "GET") {
          if (!workerVersionUploaded) {
            return Response.json(
              { success: false, errors: [{ code: 10007, message: "not found" }] },
              { status: 404 },
            );
          }
          return Response.json({ success: true, result: [] });
        }
        if (
          url.pathname.endsWith("/workers/scripts/zero-ver-worker/deployments") &&
          method === "GET"
        ) {
          if (!workerVersionUploaded) {
            return Response.json(
              { success: false, errors: [{ code: 10007, message: "not found" }] },
              { status: 404 },
            );
          }
          return Response.json({ success: true, result: { deployments: [] } });
        }
        if (
          url.pathname.endsWith("/workers/scripts/zero-ver-worker/deployments") &&
          method === "POST"
        ) {
          return Response.json({
            success: true,
            result: {
              id: "dep-zero-1",
              versions: [{ version_id: "ver-zero-0001", percentage: 100 }],
            },
          });
        }
        if (
          url.pathname.endsWith("/workers/scripts/zero-ver-worker/subdomain") &&
          method === "GET"
        ) {
          if (!workerVersionUploaded) {
            return Response.json(
              { success: false, errors: [{ code: 10007, message: "not found" }] },
              { status: 404 },
            );
          }
          return Response.json({
            success: true,
            result: { enabled: false, previews_enabled: false },
          });
        }
        if (url.pathname.endsWith("/workers/workers/zero-ver-worker") && method === "GET") {
          return Response.json({
            success: true,
            result: {
              id: "w-zero",
              name: "zero-ver-worker",
              subdomain: {
                enabled: false,
                previews_enabled: false,
                url: "https://zero-ver-worker.acct.workers.dev",
                preview_url_suffix: "zero-ver-worker.acct.workers.dev",
              },
            },
          });
        }
        if (
          url.pathname.endsWith("/workers/scripts/zero-ver-worker/subdomain") &&
          method === "POST"
        ) {
          if (!workerVersionUploaded) {
            return Response.json(
              { success: false, errors: [{ code: 10007, message: "not found" }] },
              { status: 404 },
            );
          }
          capturedSubdomainBody = (await req.json()) as Record<string, unknown>;
          return Response.json({
            success: true,
            result: {
              enabled: Boolean(capturedSubdomainBody.enabled),
              previews_enabled: Boolean(capturedSubdomainBody.previews_enabled),
            },
          });
        }
        throw new Error(`Unexpected fetch ${method} ${url.pathname}`);
      }),
    );

    // Before first upload, setSubdomain 404 translates into actionable ActionApplyError
    const prematureSubId = await h.bound.submit(
      h.queue,
      "setSubdomain",
      { enabled: true },
      { fence: { generation: AUTHORITY } },
    );
    await expect(h.bound.apply(prematureSubId, { generation: AUTHORITY })).rejects.toThrow(
      /has no uploaded script version yet/,
    );

    // Upload 0-version Worker with explicit binding -> falls back to POST /workers/workers/{worker_id}/versions
    const file = await h.files.capture(
      new TextEncoder().encode("export default { fetch() { return new Response('zero'); } };"),
    );
    const provId = "prov:ver:00000000-1111-4222-8333-444444444444";
    h.host.recordProvisionalVersion?.(provId, { status: "pending" });

    const uploadId = await h.bound.submit(
      h.queue,
      "uploadVersionConfig",
      {
        mainModule: "index.js",
        modules: [{ filename: "index.js", file }],
        keepBindings: true,
        bindings: [{ name: "ENV_NAME", type: "plain_text", text: "prod" }],
        provisionalVersionId: provId,
      },
      { fence: { generation: AUTHORITY } },
    );
    await h.bound.apply(uploadId, { generation: AUTHORITY });
    expect(workerVersionUploaded).toBe(true);
    expect(capturedVersionCreateBody).toMatchObject({
      main_module: "index.js",
      compatibility_date: "2026-03-01",
      bindings: [{ name: "ENV_NAME", type: "plain_text", text: "prod" }],
    });
    expect(h.host.getProvisionalVersion?.(provId)).toMatchObject({
      status: "resolved",
      realVersionId: "ver-zero-0001",
      wasZeroVersionWorker: true,
    });

    // Enable workers.dev subdomain + preview URLs
    const subId = await h.bound.submit(
      h.queue,
      "setSubdomain",
      { enabled: true, previewsEnabled: true },
      { fence: { generation: AUTHORITY } },
    );
    await h.bound.apply(subId, { generation: AUTHORITY });
    expect(capturedSubdomainBody).toEqual({ enabled: true, previews_enabled: true });
  });

  it("auto-carries OpenAPI-writable settings on uploadVersion, applies settings overrides/null clears, and rejects Worker-level or managed fields", async () => {
    expect(() =>
      validateUploadVersionInput({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default {}" }],
        settings: { bindings: [] },
      }),
    ).toThrow(/dedicated uploadVersion parameter/i);
    expect(() =>
      validateUploadVersionInput({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default {}" }],
        settings: { logpush: false },
      }),
    ).toThrow(/read-only or Worker-level/i);

    const h = createHarness();
    const uploadedMetadatas: Array<Record<string, unknown>> = [];
    let uploadNum = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : undefined;
        const url = new URL(req ? req.url : input instanceof URL ? input.href : String(input));
        const method = (init?.method ?? req?.method ?? "GET").toUpperCase();

        if (url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/settings`) && method === "GET") {
          return Response.json({
            success: true,
            result: {
              compatibility_date: "2026-01-15",
              compatibility_flags: ["nodejs_compat"],
              usage_model: "standard",
              placement: { mode: "smart" },
              limits: { cpu_ms: 50 },
              cache_options: { enabled: true },
              logpush: true,
              observability: { enabled: true },
              exports_reconciliation: { status: "ok" },
              bindings: [{ name: "PROD_DB", type: "d1", id: "db-1" }],
            },
          });
        }
        if (url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/secrets`) && method === "GET") {
          return Response.json({ success: true, result: [] });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/subdomain`) &&
          method === "GET"
        ) {
          return Response.json({
            success: true,
            result: { enabled: false, previews_enabled: false },
          });
        }
        if (url.pathname.endsWith(`/workers/workers/${SCRIPT_NAME}`) && method === "GET") {
          return Response.json({
            success: true,
            result: {
              id: SCRIPT_NAME,
              name: SCRIPT_NAME,
              subdomain: { enabled: false, previews_enabled: false },
            },
          });
        }
        if (url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/deployments`) && method === "GET") {
          return Response.json({
            success: true,
            result: {
              deployments: [{ id: "dep-1", versions: [{ version_id: "ver-000", percentage: 100 }] }],
            },
          });
        }
        if (url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/versions`) && method === "GET") {
          return Response.json({
            success: true,
            result: { items: [{ id: "ver-000", number: 1 }] },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/versions`) &&
          method === "POST"
        ) {
          const body = init?.body ?? (req ? await req.formData() : undefined);
          if (body instanceof FormData) {
            const metaPart = body.get("metadata");
            const metaText =
              metaPart instanceof Blob ? await metaPart.text() : String(metaPart ?? "{}");
            uploadedMetadatas.push(JSON.parse(metaText) as Record<string, unknown>);
          }
          uploadNum++;
          return Response.json({
            success: true,
            result: { id: `ver-carry-${uploadNum}`, number: uploadNum },
          });
        }
        throw new Error(`Unexpected fetch(${method} ${url.pathname})`);
      }),
    );

    // 1. Code-only uploadVersion auto-carries placement, limits, cache_options, compatibility_*, usage_model
    //    while stripping Worker-level/readOnly fields (logpush, observability, exports_reconciliation).
    const codeOnlyPayload = await captureUploadPayload(
      h.files,
      "export default { fetch() { return new Response('v1'); } };",
    );
    const id1 = await h.bound.submit(h.queue, "uploadVersion", codeOnlyPayload, {
      fence: { generation: AUTHORITY },
    });
    await h.bound.apply(id1, { generation: AUTHORITY });

    expect(uploadedMetadatas[0]).toMatchObject({
      main_module: "index.js",
      compatibility_date: "2026-01-15",
      compatibility_flags: ["nodejs_compat"],
      usage_model: "standard",
      placement: { mode: "smart" },
      limits: { cpu_ms: 50 },
      cache_options: { enabled: true },
      keep_bindings: expect.arrayContaining([
        "secret_text",
        "secret_key",
        "plain_text",
        "json",
        "d1",
      ]),
    });
    expect(uploadedMetadatas[0]).not.toHaveProperty("logpush");
    expect(uploadedMetadatas[0]).not.toHaveProperty("observability");
    expect(uploadedMetadatas[0]).not.toHaveProperty("exports_reconciliation");

    // 2. Explicit settings overrides + null clear update limits, remove placement, and preserve cache_options.
    const overridePayload = {
      ...(await captureUploadPayload(
        h.files,
        "export default { fetch() { return new Response('v2'); } };",
      )),
      settings: { limits: { cpu_ms: 120 }, placement: null },
    };
    const id2 = await h.bound.submit(h.queue, "uploadVersionConfig", overridePayload, {
      fence: { generation: AUTHORITY },
    });
    await h.bound.apply(id2, { generation: AUTHORITY });

    expect(uploadedMetadatas[1]).toMatchObject({
      main_module: "index.js",
      compatibility_date: "2026-01-15",
      limits: { cpu_ms: 120 },
      cache_options: { enabled: true },
    });
    expect(uploadedMetadatas[1]).not.toHaveProperty("placement");
  });

  it("rejects compatibility_date, compatibility_flags, and usage_model inside uploadVersion.settings", () => {
    for (const field of ["compatibility_date", "compatibility_flags", "usage_model"] as const) {
      expect(() =>
        validateUploadVersionInput({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          settings: { [field]: field === "compatibility_flags" ? [] : "2026-01-01" },
        }),
      ).toThrow(new RegExp(`cannot override "${field}".*dedicated uploadVersion parameter`, "i"));
    }
  });

  it("renders honest approval-card wording for no-op null settings and empty compatibility flags, and concise provisional rejection errors", async () => {
    const h = createHarness();
    const payload = await captureUploadPayload(h.files);
    const noopCard = WORKER_ACTION_DEFINITIONS.uploadVersion.describe(
      {
        ...payload,
        provisionalVersionId: "prov-noop",
        compatibilityFlags: [],
        settings: { placement: null },
        stateDiff: {
          beforeSnapshotDigest: "digest-1",
          summary: [],
          addedKeys: [],
          removedKeys: [],
          modifiedKeys: [],
          hasDestructiveChange: false,
          omitsInheritedBindings: false,
        },
      },
      h.host,
    );
    const renderedJson = JSON.stringify(noopCard);
    expect(renderedJson).toContain("placement: (already unset)");
    expect(renderedJson).not.toContain("placement: <clear>");
    expect(renderedJson).toContain('"value":"(none)"');
    expect(renderedJson).not.toContain("clear existing flags");

    const clearCard = WORKER_ACTION_DEFINITIONS.uploadVersion.describe(
      {
        ...payload,
        provisionalVersionId: "prov-clear",
        compatibilityFlags: [],
        settings: { placement: null },
        stateDiff: {
          beforeSnapshotDigest: "digest-1",
          summary: [
            '~ compatibility_flags: ["nodejs_compat"] -> []',
            '- placement: {"mode":"smart"}',
          ],
          addedKeys: [],
          removedKeys: ["placement"],
          modifiedKeys: ["compatibility_flags"],
          hasDestructiveChange: true,
          omitsInheritedBindings: false,
        },
      },
      h.host,
    );
    const clearJson = JSON.stringify(clearCard);
    expect(clearJson).toContain("placement: <clear>");
    expect(clearJson).toContain("(none -- clear existing flags)");
    const id = await h.bound.submit(
      h.queue,
      "uploadVersion",
      {
        ...payload,
        provisionalVersionId: "prov-reject-clean",
      },
      { fence: { generation: AUTHORITY } },
    );
    await h.bound.reject(id);
    expect(h.host.getProvisionalVersion?.("prov-reject-clean")).toEqual({
      status: "rejected",
      reason: "rejected before applying",
    });

    const zeroInheritedReplaceCard = await WORKER_ACTION_DEFINITIONS.uploadVersionConfig.describe(
      {
        ...payload,
        provisionalVersionId: "prov-replace-0",
        keepBindings: false,
        bindings: [{ name: "STAGE", type: "plain_text", text: "canary" }],
        escalationReason:
          "Version upload replaces Worker binding table (keepBindings: false), declares 1 explicit binding change(s), changes compatibility_date (2026-04-01); manual approval required.",
        stateDiff: {
          beforeSnapshotDigest: "digest-1",
          summary: ["+ STAGE (plain_text)", "~ module index.js"],
          addedKeys: ["STAGE"],
          removedKeys: [],
          modifiedKeys: ["index.js"],
          hasDestructiveChange: false,
          omitsInheritedBindings: true,
        },
      },
      h.host,
    );
    const zeroInheritedJson = JSON.stringify(zeroInheritedReplaceCard);
    expect(zeroInheritedReplaceCard.description).toContain(
      "Version upload replaces Worker binding table (keepBindings: false), declares 1 explicit binding change(s), changes compatibility_date (2026-04-01); manual approval required.",
    );
    expect(zeroInheritedJson).toContain(
      "NO (replaces binding table with 1 declared binding; 0 inherited entries removed)",
    );
    expect(zeroInheritedJson).not.toContain("NO (bindings cleared)");
    expect(zeroInheritedJson).toContain(
      "MANUAL REVIEW - mutates Worker bindings or runtime config (0% live traffic until deployVersion)",
    );
    expect(zeroInheritedJson).not.toContain("ESCALATED -");

    const deployCard = await WORKER_ACTION_DEFINITIONS.deployVersion.describe(
      {
        versions: [
          { versionId: "f9272e4a-de54-4131-b935-c9bb66b3f7ef", percentage: 80 },
          { versionId: "prov:ver:canary-9999", percentage: 20 },
        ],
      },
      h.host,
    );
    expect(deployCard.description).toContain("f9272e4a@80%, prov:ver:canary-9999@20%");

    const rollbackCard = await WORKER_ACTION_DEFINITIONS.rollbackDeployment.describe(
      {
        versionId: "f9272e4a-de54-4131-b935-c9bb66b3f7ef",
      },
      h.host,
    );
    expect(rollbackCard.description).toContain("f9272e4a");
  });

  it("verifies pinned workerId identity before name-based mutations and deletes by immutable workerId", async () => {
    const h = createHarness({ workerId: "worker-uuid-pinned" });
    const requests: string[] = [];
    let reportedName = "renamed-other-worker";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        requests.push(`${req.method} ${url.pathname}`);
        if (
          url.pathname === `/client/v4/accounts/${ACCOUNT_ID}/workers/workers/worker-uuid-pinned` &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: { id: "worker-uuid-pinned", name: reportedName },
          });
        }
        if (
          url.pathname === `/client/v4/accounts/${ACCOUNT_ID}/workers/workers/worker-uuid-pinned` &&
          req.method === "DELETE"
        ) {
          return Response.json({ success: true, result: null });
        }
        throw new Error(`Unexpected fetch(${req.method} ${url.pathname})`);
      }),
    );

    // 1. Pinned workerId now resolves to a different name -> putSecret fails cleanly BEFORE mutating /scripts/{name}/secrets.
    const secretId = await h.bound.submit(
      h.queue,
      "putSecret",
      { name: "API_TOKEN", ...h.stageSecret("super-secret") },
      { fence: { generation: AUTHORITY } },
    );
    const err = await h.bound.apply(secretId, { generation: AUTHORITY }).catch((e) => e);
    expect(err).toBeInstanceOf(ActionApplyError);
    expect(err.message).toMatch(/worker-uuid-pinned.*renamed-other-worker/i);
    expect(requests).toEqual([
      `GET /client/v4/accounts/${ACCOUNT_ID}/workers/workers/worker-uuid-pinned`,
    ]);

    // 2. deleteScript deletes by immutable workerId route instead of mutable script name.
    reportedName = SCRIPT_NAME;
    requests.length = 0;
    const deleteId = await h.bound.submit(h.queue, "deleteScript", undefined, {
      fence: { generation: AUTHORITY },
    });
    await h.bound.apply(deleteId, { generation: AUTHORITY });
    expect(h.journal.wasApplied(deleteId)).toBe(true);
    expect(requests).toEqual([
      `GET /client/v4/accounts/${ACCOUNT_ID}/workers/workers/worker-uuid-pinned`,
      `DELETE /client/v4/accounts/${ACCOUNT_ID}/workers/workers/worker-uuid-pinned`,
    ]);
  });

  it("blocks auto-approved uploadVersion when live previews_enabled is true while allowing manual uploadVersionConfig (#1399.1)", async () => {
    const h = createHarness();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/settings`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: { compatibility_date: "2026-01-15", bindings: [] },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/secrets`) &&
          req.method === "GET"
        ) {
          return Response.json({ success: true, result: [] });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/subdomain`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: { enabled: false, previews_enabled: true },
          });
        }
        if (url.pathname.endsWith(`/workers/workers/${SCRIPT_NAME}`) && req.method === "GET") {
          return Response.json({
            success: true,
            result: {
              id: SCRIPT_NAME,
              name: SCRIPT_NAME,
              subdomain: { enabled: false, previews_enabled: true },
            },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/deployments`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: {
              deployments: [{ id: "dep-1", versions: [{ version_id: "ver-000", percentage: 100 }] }],
            },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/versions`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: { items: [{ id: "ver-000", number: 1 }] },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/versions`) &&
          req.method === "POST"
        ) {
          return Response.json({ success: true, result: { id: "ver-manual-1", number: 2 } });
        }
        throw new Error(`Unexpected fetch(${req.method} ${url.pathname})`);
      }),
    );

    const autoPayload = {
      ...(await captureUploadPayload(
        h.files,
        "export default { fetch() { return new Response('v2'); } };",
      )),
      provisionalVersionId: "prov:ver:auto-preview-blocked",
    };
    const autoRef = autoPayload.modules[0]!.file;
    const autoId = await h.bound.submit(h.queue, "uploadVersion", autoPayload, {
      fence: { generation: AUTHORITY },
    });
    await expect(h.applyWithCleanup(autoId)).rejects.toThrow(
      /preview URLs are enabled or unknown/i,
    );
    await expect(h.files.read(autoRef)).rejects.toThrow();
    expect(h.host.getProvisionalVersion?.("prov:ver:auto-preview-blocked")).toEqual({
      status: "failed",
      reason: expect.stringMatching(/preview URLs are enabled or unknown/i),
    });

    const manualPayload = {
      ...(await captureUploadPayload(
        h.files,
        "export default { fetch() { return new Response('v2'); } };",
      )),
      provisionalVersionId: "prov:ver:manual-preview-ok",
    };
    const manualId = await h.bound.submit(h.queue, "uploadVersionConfig", manualPayload, {
      fence: { generation: AUTHORITY },
    });
    await h.applyWithCleanup(manualId);
    expect(h.host.getProvisionalVersion?.("prov:ver:manual-preview-ok")).toMatchObject({
      status: "resolved",
      realVersionId: "ver-manual-1",
    });
  });

  it("rejects write-only, unmodeled, and nested credential keys in uploadVersion settings (#1399.2)", () => {
    const base = {
      mainModule: "index.js",
      modules: [{ filename: "index.js", content: "export default {};" }],
    };
    expect(() =>
      validateUploadVersionInput({ ...base, settings: { assets: { jwt: "secret-jwt" } } }),
    ).toThrow(/not a modeled round-trippable|write-only|non-round-trippable|credential/i);
    expect(() => validateUploadVersionInput({ ...base, settings: { exports: ["Foo"] } })).toThrow(
      /write-only|non-round-trippable/i,
    );
    expect(() =>
      validateUploadVersionInput({ ...base, settings: { migrations: { tag: "v1" } } }),
    ).toThrow(/write-only|non-round-trippable/i);
    expect(() =>
      validateUploadVersionInput({ ...base, settings: { unknown_vendor_knob: { enabled: true } } }),
    ).toThrow(/not a modeled round-trippable version setting/i);
    expect(() =>
      validateUploadVersionInput({
        ...base,
        settings: { limits: { cpu_ms: 50, api_key: "secret" } },
      }),
    ).toThrow(/secret or credential/i);

    const ok = validateUploadVersionInput({
      ...base,
      settings: {
        limits: { cpu_ms: 50 },
        placement: { mode: "smart" },
        cache_options: { enabled: true },
      },
    });
    expect(ok.settings).toEqual({
      cache_options: { enabled: true },
      limits: { cpu_ms: 50 },
      placement: { mode: "smart" },
    });
  });

  it("projects only autoCarryFields from modern WorkersVersion Shape A responses (#1399.3)", async () => {
    const h = createHarness();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (url.pathname.endsWith(`/workers/workers/${SCRIPT_NAME}/versions/ver-modern-1`)) {
          return Response.json({
            success: true,
            result: {
              id: "ver-modern-1",
              number: 4,
              created_on: "2026-04-01T00:00:00Z",
              assets: { jwt: "write-only-asset-token" },
              containers: [{ class_name: "MyContainer" }],
              env: { FOO: "bar" },
              bindings: [{ name: "KV", type: "kv_namespace" }],
              compatibility_date: "2026-03-01",
              compatibility_flags: ["nodejs_compat"],
              usage_model: "standard",
              limits: { cpu_ms: 50 },
              main_module: "index.js",
              modules: [
                {
                  name: "index.js",
                  content_type: "application/javascript+module",
                  content_base64: "",
                },
              ],
            },
          });
        }
        throw new Error(`Unexpected fetch(${req.method} ${url.pathname})`);
      }),
    );

    const parsed = await fetchTargetVersionConfig(requireBoundHost(h.host), "ver-modern-1");
    expect(parsed).toBeDefined();
    expect(parsed!.unmodeledLiveFields).toBeUndefined();
    expect(parsed!.settings).toEqual({
      compatibility_date: "2026-03-01",
      compatibility_flags: ["nodejs_compat"],
      usage_model: "standard",
      limits: { cpu_ms: 50 },
    });
    expect(parsed!.compatibilityDate).toBe("2026-03-01");
    expect(parsed!.bindings).toEqual([{ name: "KV", type: "kv_namespace" }]);
    expect(parsed!.mainModule).toBe("index.js");
    expect(parsed!.modules).toEqual(["index.js"]);
  });

  it("pins latestVersionId for keepBindings uploadVersion and fails closed if version history is empty (#1399.4)", async () => {
    const h = createHarness();
    let liveVersions: Array<{ id: string; number: number }> = [{ id: "ver-drifted-9", number: 9 }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/settings`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: { compatibility_date: "2026-01-15", bindings: [] },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/secrets`) &&
          req.method === "GET"
        ) {
          return Response.json({ success: true, result: [] });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/subdomain`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: { enabled: false, previews_enabled: false },
          });
        }
        if (url.pathname.endsWith(`/workers/workers/${SCRIPT_NAME}`) && req.method === "GET") {
          return Response.json({
            success: true,
            result: {
              id: SCRIPT_NAME,
              name: SCRIPT_NAME,
              subdomain: { enabled: false, previews_enabled: false },
            },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/deployments`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: {
              deployments:
                liveVersions.length > 0
                  ? [{ id: "dep-1", versions: [{ version_id: liveVersions[0]!.id, percentage: 100 }] }]
                  : [],
            },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/versions`) &&
          req.method === "GET"
        ) {
          return Response.json({ success: true, result: { items: liveVersions } });
        }
        throw new Error(`Unexpected fetch(${req.method} ${url.pathname})`);
      }),
    );

    const expectedSnapshot: WorkerLiveSnapshot = {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      resourceId: `account/${ACCOUNT_ID}/worker/${SCRIPT_NAME}`,
      bindings: [],
      secrets: [],
      compatibilityDate: "2026-01-15",
      latestVersionId: "ver-001",
      subdomain: { enabled: false, previewsEnabled: false },
    };
    const driftedPayload = {
      ...(await captureUploadPayload(
        h.files,
        "export default { fetch() { return new Response('v2'); } };",
      )),
      keepBindings: true,
      stateDiff: {
        beforeSnapshotDigest: computeSnapshotDigest(expectedSnapshot),
        summary: ["~ module index.js"],
        addedKeys: [],
        removedKeys: [],
        modifiedKeys: ["index.js"],
        hasDestructiveChange: false,
        omitsInheritedBindings: false,
      },
    };
    const driftedId = await h.bound.submit(h.queue, "uploadVersion", driftedPayload, {
      fence: { generation: AUTHORITY },
    });
    await expect(h.applyWithCleanup(driftedId)).rejects.toThrow(
      /drifted since the approval card was generated/i,
    );

    // Fail closed when live settings exist but version history cannot identify latestVersionId.
    liveVersions = [];
    const noHistoryPayload = {
      ...(await captureUploadPayload(
        h.files,
        "export default { fetch() { return new Response('v2'); } };",
      )),
      keepBindings: true,
    };
    const noHistoryId = await h.bound.submit(h.queue, "uploadVersion", noHistoryPayload, {
      fence: { generation: AUTHORITY },
    });
    await expect(h.applyWithCleanup(noHistoryId)).rejects.toThrow(
      /Cannot verify which previous version of Worker.*will supply inherited bindings/i,
    );
  });

  it("reconciles consecutive secret mutations via provisionalDeploymentId while still rejecting out-of-band drift (#1399.5)", async () => {
    const h = createHarness();
    let liveSecrets: Array<{ name: string; type: string }> = [];
    let liveDeployments: Array<{
      id: string;
      versions: Array<{ version_id: string; percentage: number }>;
    }> = [{ id: "dep-initial", versions: [{ version_id: "ver-initial", percentage: 100 }] }];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/settings`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: {
              compatibility_date: "2026-01-15",
              bindings: liveSecrets.map((s) => ({ name: s.name, type: "secret_text" })),
            },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/secrets`) &&
          req.method === "GET"
        ) {
          return Response.json({ success: true, result: liveSecrets });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/deployments`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: {
              deployments: liveDeployments,
            },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/versions`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: {
              items: [
                { id: liveDeployments[0]!.versions[0]!.version_id, number: liveDeployments.length },
              ],
            },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/secrets`) &&
          req.method === "PUT"
        ) {
          const body = (await req.json()) as { name: string };
          liveSecrets = [
            ...liveSecrets.filter((s) => s.name !== body.name),
            { name: body.name, type: "secret_text" },
          ];
          // Cloudflare prepends a new deployment + version UUID on every secret mutation.
          liveDeployments = [
            {
              id: `dep-after-${body.name}`,
              versions: [{ version_id: `ver-after-${body.name}`, percentage: 100 }],
            },
            ...liveDeployments,
          ];
          return Response.json({ success: true, result: { name: body.name, type: "secret_text" } });
        }
        if (
          url.pathname.includes(`/workers/scripts/${SCRIPT_NAME}/secrets/`) &&
          req.method === "DELETE"
        ) {
          const name = url.pathname.split("/").pop()!;
          liveSecrets = liveSecrets.filter((s) => s.name !== name);
          liveDeployments = [
            {
              id: `dep-deleted-${name}`,
              versions: [{ version_id: `ver-deleted-${name}`, percentage: 100 }],
            },
            ...liveDeployments,
          ];
          return Response.json({ success: true, result: null });
        }
        throw new Error(`Unexpected fetch(${req.method} ${url.pathname})`);
      }),
    );

    const baseSnapshot: WorkerLiveSnapshot = {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      resourceId: `account/${ACCOUNT_ID}/worker/${SCRIPT_NAME}`,
      bindings: [],
      secrets: [],
      compatibilityDate: "2026-01-15",
      activeDeploymentId: "dep-initial",
      activeDeployment: [{ versionId: "ver-initial", percentage: 100 }],
      latestVersionId: "ver-initial",
    };
    const afterFirstSecretSnapshot: WorkerLiveSnapshot = {
      ...baseSnapshot,
      bindings: [{ name: "SECRET_A", type: "secret_text" }],
      secrets: ["SECRET_A"],
      activeDeploymentId: "prov:ver:secret-a",
      activeDeployment: [{ versionId: "prov:ver:secret-a", percentage: 100 }],
      latestVersionId: "prov:ver:secret-a",
    };

    const firstId = await h.bound.submit(
      h.queue,
      "putSecret",
      {
        name: "SECRET_A",
        ...h.stageSecret("value-a"),
        provisionalDeploymentId: "prov:ver:secret-a",
        stateDiff: {
          beforeSnapshotDigest: computeSnapshotDigest(baseSnapshot),
          summary: ["+ SECRET_A (secret_text)"],
          addedKeys: ["SECRET_A"],
          removedKeys: [],
          modifiedKeys: [],
          hasDestructiveChange: false,
          omitsInheritedBindings: false,
        },
      },
      { fence: { generation: AUTHORITY } },
    );
    const secondId = await h.bound.submit(
      h.queue,
      "putSecret",
      {
        name: "SECRET_B",
        ...h.stageSecret("value-b"),
        provisionalDeploymentId: "prov:ver:secret-b",
        stateDiff: {
          beforeSnapshotDigest: computeSnapshotDigest(afterFirstSecretSnapshot),
          summary: ["+ SECRET_B (secret_text)"],
          addedKeys: ["SECRET_B"],
          removedKeys: [],
          modifiedKeys: [],
          hasDestructiveChange: false,
          omitsInheritedBindings: false,
        },
      },
      { fence: { generation: AUTHORITY } },
    );

    await h.bound.apply(firstId, { generation: AUTHORITY });
    expect(h.host.getProvisionalVersion?.("prov:ver:secret-a")).toEqual({
      status: "resolved",
      realVersionId: "ver-after-SECRET_A",
      realDeploymentId: "dep-after-SECRET_A",
    });

    // Second secret succeeds because buildCloudflareResolvedEquivalentSnapshots reverse-maps
    // ver-after-SECRET_A / dep-after-SECRET_A back to prov:ver:secret-a.
    await h.bound.apply(secondId, { generation: AUTHORITY });
    expect(h.host.getProvisionalVersion?.("prov:ver:secret-b")).toEqual({
      status: "resolved",
      realVersionId: "ver-after-SECRET_B",
      realDeploymentId: "dep-after-SECRET_B",
    });

    // Out-of-band deployment drift STILL fails stale-diff guard.
    const afterSecondSnapshot: WorkerLiveSnapshot = {
      ...afterFirstSecretSnapshot,
      bindings: [
        { name: "SECRET_A", type: "secret_text" },
        { name: "SECRET_B", type: "secret_text" },
      ],
      secrets: ["SECRET_A", "SECRET_B"],
      activeDeploymentId: "prov:ver:secret-b",
      activeDeployment: [{ versionId: "prov:ver:secret-b", percentage: 100 }],
      latestVersionId: "prov:ver:secret-b",
    };
    liveDeployments = [
      { id: "dep-out-of-band", versions: [{ version_id: "ver-out-of-band", percentage: 100 }] },
      ...liveDeployments,
    ];
    const thirdId = await h.bound.submit(
      h.queue,
      "deleteSecret",
      {
        name: "SECRET_A",
        provisionalDeploymentId: "prov:ver:del-a",
        stateDiff: {
          beforeSnapshotDigest: computeSnapshotDigest(afterSecondSnapshot),
          summary: ["- SECRET_A (secret_text)"],
          addedKeys: [],
          removedKeys: ["SECRET_A"],
          modifiedKeys: [],
          hasDestructiveChange: true,
          omitsInheritedBindings: false,
        },
      },
      { fence: { generation: AUTHORITY } },
    );
    await expect(h.bound.apply(thirdId, { generation: AUTHORITY })).rejects.toThrow(
      /drifted since the approval card was generated/i,
    );
  });

  it("supports >1 MiB base64 version module responses via MAX_VERSION_MODULES_RESPONSE_BYTES (#1399.7)", async () => {
    const h = createHarness();
    const bigBase64 = "A".repeat(1_600_000); // ~1.6 MiB JSON payload > 1 MiB default HttpClient cap
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          success: true,
          result: {
            id: "ver-big-1",
            main_module: "index.js",
            modules: [
              {
                name: "index.js",
                content_type: "application/javascript+module",
                content_base64: bigBase64,
              },
            ],
          },
        }),
      ),
    );

    const client = workerClient(requireBoundHost(h.host), {
      maxResponseBytes: MAX_VERSION_MODULES_RESPONSE_BYTES,
    });
    const res = await client.get(
      "/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}",
      {
        path: { version_id: "ver-big-1" },
        query: { include: "modules" },
      },
    );
    expect(res.data.result?.modules?.[0]?.content_base64?.length).toBe(1_600_000);
  });

  it("pins exposed deployment and latest version in setSubdomain and deleteScript stale-diff guards (#1399.8, #1399.9)", async () => {
    const h = createHarness();
    let liveLatestVersion = "ver-001";
    let liveDeploymentVersion = "ver-001";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/settings`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: { compatibility_date: "2026-01-15", bindings: [] },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/secrets`) &&
          req.method === "GET"
        ) {
          return Response.json({ success: true, result: [] });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/deployments`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: {
              deployments: [
                { id: "dep-1", versions: [{ version_id: liveDeploymentVersion, percentage: 100 }] },
              ],
            },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/versions`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: { items: [{ id: liveLatestVersion, number: 1 }] },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/subdomain`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: { enabled: false, previews_enabled: false },
          });
        }
        if (url.pathname.endsWith(`/workers/workers/${SCRIPT_NAME}`) && req.method === "GET") {
          return Response.json({
            success: true,
            result: {
              id: SCRIPT_NAME,
              name: SCRIPT_NAME,
              subdomain: { enabled: false, previews_enabled: false },
            },
          });
        }
        throw new Error(`Unexpected fetch(${req.method} ${url.pathname})`);
      }),
    );

    const subCard = await WORKER_ACTION_DEFINITIONS.setSubdomain.describe(
      {
        enabled: true,
        previewsEnabled: true,
        exposedDeployment: [{ versionId: "f9272e4a-de54-4131-b935-c9bb66b3f7ef", percentage: 100 }],
        exposedLatestVersionId: "a1b2c3d4-0000-4000-8000-000000000001",
      },
      h.host,
    );
    const subCardJson = JSON.stringify(subCard);
    expect(subCardJson).toContain("Exposed deployment");
    expect(subCardJson).toContain("f9272e4a@100%");
    expect(subCardJson).toContain("Latest version exposed via previews");
    expect(subCardJson).toContain("a1b2c3d4");

    const baseSubSnapshot: WorkerLiveSnapshot = {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      resourceId: `account/${ACCOUNT_ID}/worker/${SCRIPT_NAME}`,
      bindings: [],
      secrets: [],
      compatibilityDate: "2026-01-15",
      activeDeploymentId: "dep-1",
      activeDeployment: [{ versionId: "ver-001", percentage: 100 }],
      latestVersionId: "ver-001",
      subdomain: { enabled: false, previewsEnabled: false },
    };

    // Out-of-band undeployed version upload drifts latestVersionId -> both setSubdomain(previewsEnabled:true) and deleteScript fail!
    liveLatestVersion = "ver-002-out-of-band";
    const subId = await h.bound.submit(
      h.queue,
      "setSubdomain",
      {
        enabled: true,
        previewsEnabled: true,
        exposedDeployment: [{ versionId: "ver-001", percentage: 100 }],
        exposedLatestVersionId: "ver-001",
        stateDiff: {
          beforeSnapshotDigest: computeSnapshotDigest(baseSubSnapshot),
          summary: ["~ subdomain: disabled -> enabled (previews: enabled)"],
          addedKeys: [],
          removedKeys: [],
          modifiedKeys: ["subdomain"],
          hasDestructiveChange: false,
          omitsInheritedBindings: false,
        },
      },
      { fence: { generation: AUTHORITY } },
    );
    await expect(h.bound.apply(subId, { generation: AUTHORITY })).rejects.toThrow(
      /drifted since the approval card was generated/i,
    );

    const baseDelSnapshot: WorkerLiveSnapshot = {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      resourceId: `account/${ACCOUNT_ID}/worker/${SCRIPT_NAME}`,
      bindings: [],
      secrets: [],
      compatibilityDate: "2026-01-15",
      activeDeploymentId: "dep-1",
      activeDeployment: [{ versionId: "ver-001", percentage: 100 }],
      latestVersionId: "ver-001",
    };
    const delId = await h.bound.submit(
      h.queue,
      "deleteScript",
      {
        stateDiff: {
          beforeSnapshotDigest: computeSnapshotDigest(baseDelSnapshot),
          summary: ["- worker billing-worker"],
          addedKeys: [],
          removedKeys: [SCRIPT_NAME],
          modifiedKeys: [],
          hasDestructiveChange: true,
          omitsInheritedBindings: false,
        },
      },
      { fence: { generation: AUTHORITY } },
    );
    await expect(h.bound.apply(delId, { generation: AUTHORITY })).rejects.toThrow(
      /drifted since the approval card was generated/i,
    );
  });

  it("claims setSubdomain and deleteScript before dispatch and classifies 408/503/transport failures as unknown (#1399.10)", async () => {
    const h = createHarness();
    let subCalls = 0;
    let delCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/subdomain`) &&
          req.method === "POST"
        ) {
          subCalls++;
          return new Response("Request Timeout", { status: 408 });
        }
        if (url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}`) && req.method === "DELETE") {
          delCalls++;
          throw new TypeError("socket closed after dispatch");
        }
        throw new Error(`Unexpected fetch(${req.method} ${url.pathname})`);
      }),
    );

    const subId = await h.bound.submit(
      h.queue,
      "setSubdomain",
      { enabled: true },
      { fence: { generation: AUTHORITY } },
    );
    await expect(h.bound.apply(subId, { generation: AUTHORITY })).rejects.toBeInstanceOf(
      ActionOutcomeUnknownError,
    );
    expect(subCalls).toBe(1);
    expect(h.journal.get(subId)?.state).toBe("failed");
    expect(h.journal.get(subId)?.outcome).toBe("unknown");
    await expect(h.bound.apply(subId, { generation: AUTHORITY })).rejects.toThrow();
    expect(subCalls).toBe(1);

    const delId = await h.bound.submit(h.queue, "deleteScript", undefined, {
      fence: { generation: AUTHORITY },
    });
    await expect(h.bound.apply(delId, { generation: AUTHORITY })).rejects.toBeInstanceOf(
      ActionOutcomeUnknownError,
    );
    expect(delCalls).toBe(1);
    expect(h.journal.get(delId)?.state).toBe("failed");
    expect(h.journal.get(delId)?.outcome).toBe("unknown");
    await expect(h.bound.apply(delId, { generation: AUTHORITY })).rejects.toThrow();
    expect(delCalls).toBe(1);
  });

  it("renders all authority-bearing fields in formatBindingForApproval and uploadVersionConfig approval cards (#1399.11)", async () => {
    expect(
      formatBindingForApproval({
        name: "AUTH",
        type: "service",
        service: "auth-worker",
        environment: "staging",
        entrypoint: "AdminRpc",
      }),
    ).toBe("AUTH (service -> auth-worker@staging#AdminRpc)");

    const doProd = formatBindingForApproval({
      name: "ROOMS",
      type: "durable_object_namespace",
      class_name: "ChatRoom",
      script_name: "chat-host",
      environment: "prod",
      namespace_id: "ns-123",
    });
    const doStaging = formatBindingForApproval({
      name: "ROOMS",
      type: "durable_object_namespace",
      class_name: "ChatRoom",
      script_name: "chat-other",
      environment: "staging",
    });
    expect(doProd).toBe(
      "ROOMS (durable_object_namespace -> class=ChatRoom, script=chat-host, env=prod, namespace=ns-123)",
    );
    expect(doStaging).toBe(
      "ROOMS (durable_object_namespace -> class=ChatRoom, script=chat-other, env=staging)",
    );
    expect(doProd).not.toBe(doStaging);

    expect(
      formatBindingForApproval({
        name: "BILLING_WF",
        type: "workflow",
        workflow_name: "invoice-flow",
        script_name: "wf-host",
        class_name: "InvoiceWorkflow",
      }),
    ).toBe("BILLING_WF (workflow -> invoice-flow, script=wf-host, class=InvoiceWorkflow)");

    expect(
      formatBindingForApproval({
        name: "MAILER",
        type: "send_email",
        destination_address: "ops@example.com",
        allowed_destination_addresses: ["a@example.com", "b@example.com"],
        allowed_sender_addresses: ["noreply@example.com"],
      }),
    ).toBe(
      "MAILER (send_email -> to=ops@example.com; allowed_to=[a@example.com, b@example.com]; allowed_from=[noreply@example.com])",
    );
    expect(formatBindingForApproval({ name: "MAILER_OPEN", type: "send_email" })).toBe(
      "MAILER_OPEN (send_email -> unrestricted)",
    );
    expect(
      formatBindingForApproval({
        name: "MAILER_EMPTY",
        type: "send_email",
        allowed_destination_addresses: [],
      }),
    ).toBe("MAILER_EMPTY (send_email -> allowed_to=[])");
    expect(formatBindingForApproval({ name: "METRICS", type: "analytics_engine" })).toBe(
      "METRICS (analytics_engine)",
    );

    const h = createHarness();
    const payload = {
      ...(await captureUploadPayload(
        h.files,
        "export default { fetch() { return new Response('ok'); } }",
      )),
      provisionalVersionId: "prov:ver:bindings-card",
      keepBindings: true,
      bindings: [
        {
          name: "ROOMS",
          type: "durable_object_namespace" as const,
          class_name: "ChatRoom",
          script_name: "chat-host",
          environment: "prod",
        },
        {
          name: "AUTH",
          type: "service" as const,
          service: "auth-worker",
          environment: "staging",
          entrypoint: "AdminRpc",
        },
        {
          name: "MAILER",
          type: "send_email" as const,
          allowed_destination_addresses: ["a@example.com"],
          allowed_sender_addresses: ["noreply@example.com"],
        },
      ],
    };
    const card = await WORKER_ACTION_DEFINITIONS.uploadVersionConfig.describe(payload, h.host);
    const cardJson = JSON.stringify(card);
    expect(cardJson).toContain("script=chat-host, env=prod");
    expect(cardJson).toContain("auth-worker@staging#AdminRpc");
    expect(cardJson).toContain("allowed_to=[a@example.com]; allowed_from=[noreply@example.com]");
  });

  it("skips secret provisional reconciliation when an intervening deployment breaks exact single-child lineage (#1399.2)", async () => {
    const h = createHarness();
    let liveSecrets: Array<{ name: string; type: string }> = [];
    let liveDeployments: Array<{
      id: string;
      versions: Array<{ version_id: string; percentage: number }>;
    }> = [{ id: "dep-initial", versions: [{ version_id: "ver-initial", percentage: 100 }] }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const url = new URL(req.url);
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/settings`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: {
              compatibility_date: "2026-01-15",
              bindings: liveSecrets.map((s) => ({ name: s.name, type: "secret_text" })),
            },
          });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/secrets`) &&
          req.method === "GET"
        ) {
          return Response.json({ success: true, result: liveSecrets });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/deployments`) &&
          req.method === "GET"
        ) {
          return Response.json({ success: true, result: { deployments: liveDeployments } });
        }
        if (
          url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/versions`) &&
          req.method === "GET"
        ) {
          return Response.json({
            success: true,
            result: { items: [{ id: liveDeployments[0]!.versions[0]!.version_id, number: 1 }] },
          });
        }
        if (
          url.pathname.includes(`/workers/scripts/${SCRIPT_NAME}/secrets`) &&
          req.method === "PUT"
        ) {
          const body = (await req.json()) as { name: string };
          liveSecrets = [
            ...liveSecrets.filter((s) => s.name !== body.name),
            { name: body.name, type: "secret_text" },
          ];
          // Simulate OUR secret write followed immediately by an out-of-band operator write before GET /deployments!
          liveDeployments = [
            {
              id: "dep-operator-intervened",
              versions: [{ version_id: "ver-operator-intervened", percentage: 100 }],
            },
            {
              id: `dep-after-${body.name}`,
              versions: [{ version_id: `ver-after-${body.name}`, percentage: 100 }],
            },
            ...liveDeployments,
          ];
          return Response.json({ success: true, result: { name: body.name, type: "secret_text" } });
        }
        throw new Error(`Unexpected fetch(${req.method} ${url.pathname})`);
      }),
    );

    const baseSnapshot: WorkerLiveSnapshot = {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      resourceId: `account/${ACCOUNT_ID}/worker/${SCRIPT_NAME}`,
      bindings: [],
      secrets: [],
      compatibilityDate: "2026-01-15",
      activeDeploymentId: "dep-initial",
      activeDeployment: [{ versionId: "ver-initial", percentage: 100 }],
      latestVersionId: "ver-initial",
    };
    const afterFirstSnapshot: WorkerLiveSnapshot = {
      ...baseSnapshot,
      bindings: [{ name: "SECRET_A", type: "secret_text" }],
      secrets: ["SECRET_A"],
      activeDeploymentId: "prov:ver:secret-race-a",
      activeDeployment: [{ versionId: "prov:ver:secret-race-a", percentage: 100 }],
      latestVersionId: "prov:ver:secret-race-a",
    };
    const firstId = await h.bound.submit(
      h.queue,
      "putSecret",
      {
        name: "SECRET_A",
        ...h.stageSecret("value-a"),
        provisionalDeploymentId: "prov:ver:secret-race-a",
        stateDiff: {
          beforeSnapshotDigest: computeSnapshotDigest(baseSnapshot),
          summary: ["+ SECRET_A (secret_text)"],
          addedKeys: ["SECRET_A"],
          removedKeys: [],
          modifiedKeys: [],
          hasDestructiveChange: false,
          omitsInheritedBindings: false,
        },
      },
      { fence: { generation: AUTHORITY } },
    );
    const secondId = await h.bound.submit(
      h.queue,
      "putSecret",
      {
        name: "SECRET_B",
        ...h.stageSecret("value-b"),
        provisionalDeploymentId: "prov:ver:secret-race-b",
        stateDiff: {
          beforeSnapshotDigest: computeSnapshotDigest(afterFirstSnapshot),
          summary: ["+ SECRET_B (secret_text)"],
          addedKeys: ["SECRET_B"],
          removedKeys: [],
          modifiedKeys: [],
          hasDestructiveChange: false,
          omitsInheritedBindings: false,
        },
      },
      { fence: { generation: AUTHORITY } },
    );

    await h.bound.apply(firstId, { generation: AUTHORITY });
    // Lineage had an intervening operator deployment, so prov:ver:secret-race-a must NOT be reconciled!
    expect(h.host.getProvisionalVersion?.("prov:ver:secret-race-a")).toBeUndefined();
    // Consequently, the dependent secret action fails stale-diff and must be restaged against fresh state.
    await expect(h.bound.apply(secondId, { generation: AUTHORITY })).rejects.toThrow(
      /drifted since the approval card was generated/i,
    );
  });

  it("propagates full plain_text and json binding values to ActionDescriptionBuilder so truncation clears descriptionIsComplete (#1399.5)", async () => {
    const longPlainText = "x".repeat(100_000);
    const formattedPlain = formatBindingForApproval({
      name: "BIG_VAR",
      type: "plain_text",
      text: longPlainText,
    });
    expect(formattedPlain).toContain(longPlainText);

    const longJson = { payload: "y".repeat(100_000) };
    const formattedJson = formatBindingForApproval({
      name: "BIG_JSON",
      type: "json",
      json: longJson,
    });
    expect(formattedJson).toContain(longJson.payload);

    const h = createHarness();
    const payload = {
      ...(await captureUploadPayload(
        h.files,
        "export default { fetch() { return new Response('ok'); } }",
      )),
      provisionalVersionId: "prov:ver:big-binding-card",
      keepBindings: true,
      bindings: [{ name: "BIG_VAR", type: "plain_text" as const, text: longPlainText }],
    };
    const card = await WORKER_ACTION_DEFINITIONS.uploadVersionConfig.describe(payload, h.host);
    expect(card.descriptionIsComplete).toBeFalsy();
  });

  it("matches mixed real + provisional deployment splits in buildCloudflareResolvedEquivalentSnapshots (#1399.9)", () => {
    const h = createHarness();
    h.host.recordProvisionalVersion?.("prov:ver:old-upload", {
      status: "resolved",
      realVersionId: "ver-real-old",
    });
    h.host.recordProvisionalVersion?.("prov:ver:new-upload", {
      status: "resolved",
      realVersionId: "ver-real-new",
    });
    const bound = requireBoundHost(h.host);
    // Live state after canary deploy has two real UUIDs.
    const liveSnapshot: WorkerLiveSnapshot = {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      resourceId: `account/${ACCOUNT_ID}/worker/${SCRIPT_NAME}`,
      bindings: [],
      secrets: [],
      activeDeployment: [
        { versionId: "ver-real-old", percentage: 90 },
        { versionId: "ver-real-new", percentage: 10 },
      ],
      latestVersionId: "ver-real-new",
    };
    // Staged routing action hashed the mixed split: older real UUID + newer provisional handle.
    const expectedMixedSnapshot: WorkerLiveSnapshot = {
      ...liveSnapshot,
      activeDeployment: [
        { versionId: "ver-real-old", percentage: 90 },
        { versionId: "prov:ver:new-upload", percentage: 10 },
      ],
      latestVersionId: "prov:ver:new-upload",
    };
    const candidates = buildCloudflareResolvedEquivalentSnapshots(bound, liveSnapshot);
    const candidateDigests = new Set(candidates.map((c) => computeSnapshotDigest(c)));
    expect(candidateDigests.has(computeSnapshotDigest(expectedMixedSnapshot))).toBe(true);
  });

  it("only normalizes 0-version predecessor when live settings match approved initial upload (#1399.1)", () => {
    const h = createHarness();
    h.host.recordProvisionalVersion?.("prov:ver:zero-first", {
      status: "resolved",
      realVersionId: "ver-real-first",
      wasZeroVersionWorker: true,
      initialCompatibilityDate: "2026-01-15",
      initialCompatibilityFlags: ["nodejs_compat"],
      initialUsageModel: "standard",
      initialBindings: [{ name: "MY_KV", type: "kv_namespace" }],
    });
    const bound = requireBoundHost(h.host);
    const matchingLive: WorkerLiveSnapshot = {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      resourceId: `account/${ACCOUNT_ID}/worker/${SCRIPT_NAME}`,
      bindings: [{ name: "MY_KV", type: "kv_namespace" }],
      secrets: [],
      compatibilityDate: "2026-01-15",
      compatibilityFlags: ["nodejs_compat"],
      usageModel: "standard",
      activeDeployment: [],
      latestVersionId: "ver-real-first",
    };
    const preFirstExpected: WorkerLiveSnapshot = {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      resourceId: `account/${ACCOUNT_ID}/worker/${SCRIPT_NAME}`,
      bindings: [],
      secrets: [],
      activeDeployment: [],
      latestVersionId: "prov:ver:zero-first",
    };
    const preFirstWithNullLatest: WorkerLiveSnapshot = {
      ...preFirstExpected,
      latestVersionId: null,
    };
    const matchingDigests = new Set(
      buildCloudflareResolvedEquivalentSnapshots(bound, matchingLive).map((c) =>
        computeSnapshotDigest(c),
      ),
    );
    expect(matchingDigests.has(computeSnapshotDigest(preFirstExpected))).toBe(true);
    // #1399.7: Never rewrite the resolved first version back to null, or a pre-upload
    // setSubdomain approval card naming no version would pass the fence and expose it.
    expect(matchingDigests.has(computeSnapshotDigest(preFirstWithNullLatest))).toBe(false);

    // Out-of-band edit changed compatibilityDate -> must NOT normalize back to empty 0-version baseline.
    const driftedLive: WorkerLiveSnapshot = {
      ...matchingLive,
      compatibilityDate: "2026-09-01",
    };
    const driftedDigests = new Set(
      buildCloudflareResolvedEquivalentSnapshots(bound, driftedLive).map((c) =>
        computeSnapshotDigest(c),
      ),
    );
    expect(driftedDigests.has(computeSnapshotDigest(preFirstExpected))).toBe(false);
  });

  it("stores putSecret plaintext outside journal, clears on terminal states, and documents ephemeral storage (#1399.4)", async () => {
    const h = createHarness();
    const secretText = "SUPER_SECRET_WAVE4_VALUE_999";
    const staged = h.stageSecret(secretText);
    const id = await h.bound.submit(
      h.queue,
      "putSecret",
      { name: "API_TOKEN", ...staged },
      { fence: { generation: AUTHORITY } },
    );
    const record = h.journal.get(id)!;
    expect(JSON.stringify(record)).not.toContain(secretText);
    expect(record.action.payload).toEqual({
      name: "API_TOKEN",
      secretHandle: staged.secretHandle,
      secretLength: secretText.length,
    });
    expect(h.pendingSecrets.has(staged.secretHandle)).toBe(true);

    // Rejecting clears the ephemeral secret immediately.
    await h.bound.reject(id);
    expect(h.pendingSecrets.has(staged.secretHandle)).toBe(false);

    // Missing ephemeral secret fails with ActionApplyError (not outcome-unknown).
    const stagedMissing = h.stageSecret("TEMP_SECRET");
    const missingId = await h.bound.submit(
      h.queue,
      "putSecret",
      { name: "MISSING_TOKEN", ...stagedMissing },
      { fence: { generation: AUTHORITY } },
    );
    h.pendingSecrets.delete(stagedMissing.secretHandle);
    const missingErr = await h.bound
      .apply(missingId, { generation: AUTHORITY })
      .catch((e) => e);
    expect(missingErr).toBeInstanceOf(ActionApplyError);
    expect(WORKER_SCRIPT_TYPES_CODE).toMatch(/temporarily in Durable[\s*]+Object storage outside the log/i);
  });

  it("fails closed on auto-approved uploadVersion when previews_enabled is indeterminate (#1399.5)", async () => {
    const h = createHarness();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        if (url.pathname.endsWith(`/scripts/${SCRIPT_NAME}/settings`)) {
          return Response.json({
            success: true,
            result: { bindings: [], compatibility_date: "2026-01-15" },
          });
        }
        if (
          url.pathname.endsWith(`/workers/workers/${SCRIPT_NAME}`) ||
          url.pathname.endsWith(`/scripts/${SCRIPT_NAME}/subdomain`)
        ) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "subdomain unavailable" }] },
            { status: 404 },
          );
        }
        if (url.pathname.endsWith(`/scripts/${SCRIPT_NAME}/secrets`)) {
          return Response.json({ success: true, result: [] });
        }
        if (url.pathname.endsWith(`/scripts/${SCRIPT_NAME}/versions`)) {
          return Response.json({ success: true, result: { items: [] } });
        }
        if (url.pathname.endsWith(`/scripts/${SCRIPT_NAME}/deployments`)) {
          return Response.json({ success: true, result: { deployments: [] } });
        }
        throw new Error(`Unexpected fetch(${url.pathname})`);
      }),
    );

    const payload = {
      ...(await captureUploadPayload(
        h.files,
        "export default { fetch() { return new Response('hi'); } }",
      )),
      provisionalVersionId: "prov:ver:indeterminate-preview",
      keepBindings: true,
    };
    const id = await h.bound.submit(h.queue, "uploadVersion", payload, {
      fence: { generation: AUTHORITY },
    });
    // Auto-approved uploadVersion MUST refuse when live previews_enabled cannot be proven false.
    const err = await h.bound.apply(id, { generation: AUTHORITY }).catch((e) => e);
    expect(err).toBeInstanceOf(ActionApplyError);
    expect(err.message).toMatch(/preview URLs are enabled or unknown/i);
  });

  it("rejects uploadVersion apply when live latestVersionId drifted from pinned inheritedProvisionalVersionId (#1399.6)", async () => {
    const h = createHarness();
    h.host.recordProvisionalVersion?.("prov:ver:pinned-parent", {
      status: "resolved",
      realVersionId: "ver-pinned-parent",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        if (url.pathname.endsWith(`/scripts/${SCRIPT_NAME}/settings`)) {
          return Response.json({
            success: true,
            result: { bindings: [], compatibility_date: "2026-01-15" },
          });
        }
        if (url.pathname.endsWith(`/workers/workers/${SCRIPT_NAME}`)) {
          return Response.json({
            success: true,
            result: {
              id: "worker-uuid-pinned",
              name: SCRIPT_NAME,
              subdomain: { enabled: false, previews_enabled: false },
            },
          });
        }
        if (url.pathname.endsWith(`/scripts/${SCRIPT_NAME}/subdomain`)) {
          return Response.json({
            success: true,
            result: { enabled: false, previews_enabled: false },
          });
        }
        if (url.pathname.endsWith(`/scripts/${SCRIPT_NAME}/secrets`)) {
          return Response.json({ success: true, result: [] });
        }
        if (url.pathname.endsWith(`/scripts/${SCRIPT_NAME}/versions`)) {
          return Response.json({
            success: true,
            result: {
              items: [
                { id: "ver-out-of-band-newer", number: 2 },
                { id: "ver-pinned-parent", number: 1 },
              ],
            },
          });
        }
        if (url.pathname.endsWith("/versions/ver-out-of-band-newer")) {
          return Response.json({
            success: true,
            result: {
              id: "ver-out-of-band-newer",
              number: 2,
              resources: { bindings: [], compatibility_date: "2026-01-15" },
            },
          });
        }
        if (url.pathname.endsWith(`/scripts/${SCRIPT_NAME}/deployments`)) {
          return Response.json({ success: true, result: { deployments: [] } });
        }
        throw new Error(`Unexpected fetch(${url.pathname})`);
      }),
    );

    const payload = {
      ...(await captureUploadPayload(
        h.files,
        "export default { fetch() { return new Response('v2'); } }",
      )),
      provisionalVersionId: "prov:ver:child-upload",
      inheritedProvisionalVersionId: "prov:ver:pinned-parent",
      keepBindings: true,
    };
    const id = await h.bound.submit(h.queue, "uploadVersionConfig", payload, {
      fence: { generation: AUTHORITY },
    });
    const err = await h.bound.apply(id, { generation: AUTHORITY }).catch((e) => e);
    expect(err).toBeInstanceOf(ActionApplyError);
    expect(err.message).toMatch(/newer version.*was uploaded after/i);
  });

  it("validates deployVersion split bounds allowing 0% smoke-test entries (#1399.9)", () => {
    expect(
      normalizeDeployVersionInput({
        versions: [
          { versionId: "ver-live", percentage: 100 },
          { versionId: "ver-smoke", percentage: 0 },
        ],
      }),
    ).toEqual({
      versions: [
        { versionId: "ver-live", percentage: 100 },
        { versionId: "ver-smoke", percentage: 0 },
      ],
    });
    expect(() =>
      normalizeDeployVersionInput({
        versions: [
          { versionId: "ver-live", percentage: 101 },
          { versionId: "ver-smoke", percentage: -1 },
        ],
      }),
    ).toThrow(/Between 0 and 100/i);
    expect(WORKER_SCRIPT_TYPES_CODE).toMatch(/>= 0.*<= 100/i);
  });

  it("inherits and records bindings/settings from an out-of-band undeployed latest version and fails closed if unreadable", async () => {
    const h = createHarness();
    const uploadedMetadata: Array<Record<string, unknown>> = [];
    let latestVersionReadable = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : undefined;
        const url = new URL(req ? req.url : String(input));
        const method = (init?.method ?? req?.method ?? "GET").toUpperCase();
        if (url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/settings`) && method === "GET") {
          return Response.json({
            success: true,
            result: {
              compatibility_date: "2025-01-01",
              usage_model: "standard",
              bindings: [
                { name: "PROD_DB", type: "kv_namespace" },
                { name: "PROD_SECRET", type: "secret_text" },
              ],
            },
          });
        }
        if (url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/secrets`) && method === "GET") {
          return Response.json({
            success: true,
            result: [{ name: "PROD_SECRET", type: "secret_text" }],
          });
        }
        if (url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/subdomain`) && method === "GET") {
          return Response.json({
            success: true,
            result: { enabled: false, previews_enabled: false },
          });
        }
        if (url.pathname.endsWith(`/workers/workers/${SCRIPT_NAME}`) && method === "GET") {
          return Response.json({
            success: true,
            result: {
              id: SCRIPT_NAME,
              name: SCRIPT_NAME,
              subdomain: { enabled: false, previews_enabled: false },
            },
          });
        }
        if (url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/deployments`) && method === "GET") {
          return Response.json({
            success: true,
            result: {
              deployments: [
                { id: "dep-prod", versions: [{ version_id: "ver-deployed", percentage: 100 }] },
              ],
            },
          });
        }
        if (url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/versions`) && method === "GET") {
          return Response.json({
            success: true,
            result: {
              items: [
                { id: "ver-latest", number: 2 },
                { id: "ver-deployed", number: 1 },
              ],
            },
          });
        }
        if (url.pathname.endsWith("/versions/ver-latest") && method === "GET") {
          if (!latestVersionReadable) {
            return Response.json(
              { success: false, errors: [{ code: 10007, message: "Not found" }] },
              { status: 404 },
            );
          }
          return Response.json({
            success: true,
            result: {
              id: "ver-latest",
              number: 2,
              compatibility_date: "2026-04-01",
              usage_model: "standard",
              bindings: [
                { name: "STAGING_DB", type: "kv_namespace" },
                { name: "STAGING_SECRET", type: "secret_text" },
              ],
            },
          });
        }
        if (url.pathname.endsWith(`/workers/scripts/${SCRIPT_NAME}/versions`) && method === "POST") {
          const body = init?.body ?? (req ? await req.formData() : undefined);
          if (body instanceof FormData) {
            const metaPart = body.get("metadata");
            const metaText =
              metaPart instanceof Blob ? await metaPart.text() : String(metaPart ?? "{}");
            uploadedMetadata.push(JSON.parse(metaText) as Record<string, unknown>);
          }
          return Response.json({
            success: true,
            result: { id: "ver-new-3", number: 3 },
          });
        }
        throw new Error(`Unexpected fetch(${method} ${url.pathname})`);
      }),
    );

    const payload1 = {
      ...(await captureUploadPayload(
        h.files,
        "export default { fetch() { return new Response('v3'); } }",
      )),
      provisionalVersionId: "prov:ver:from-out-of-band",
      keepBindings: true,
    };
    const id1 = await h.bound.submit(h.queue, "uploadVersion", payload1, {
      fence: { generation: AUTHORITY },
    });
    await h.bound.apply(id1, { generation: AUTHORITY });
    expect(uploadedMetadata[0]).toMatchObject({
      compatibility_date: "2026-04-01",
      usage_model: "standard",
    });
    expect(h.host.getProvisionalVersion?.("prov:ver:from-out-of-band")).toMatchObject({
      status: "resolved",
      realVersionId: "ver-new-3",
      initialCompatibilityDate: "2026-04-01",
      resolvedBindings: [
        { name: "STAGING_DB", type: "kv_namespace" },
        { name: "STAGING_SECRET", type: "secret_text" },
      ],
    });

    // Fail closed if the out-of-band undeployed latest version metadata cannot be fetched
    latestVersionReadable = false;
    const payload2 = {
      ...(await captureUploadPayload(
        h.files,
        "export default { fetch() { return new Response('v4'); } }",
      )),
      provisionalVersionId: "prov:ver:unreadable-latest",
      keepBindings: true,
    };
    const id2 = await h.bound.submit(h.queue, "uploadVersion", payload2, {
      fence: { generation: AUTHORITY },
    });
    const err = await h.bound.apply(id2, { generation: AUTHORITY }).catch((e) => e);
    expect(err).toBeInstanceOf(ActionApplyError);
    expect(err.message).toMatch(/cannot resolve metadata/i);
  });
});
