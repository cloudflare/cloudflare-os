import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionJournal, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { ProvisionalIds } from "@gadgets/gatekeeper-kit/simulation";
import { ActionFileStore, type ActionFileStorage } from "@gadgets/gatekeeper-kit/action-files";
import type { ActionDescription } from "@gadgets/workshop-shared/gatekeeper";
import {
  cfErr,
  cfNotFound,
  cfOk,
  createMockWorkersRouter,
  readMockVersionUpload,
  type MockWorkerConfig,
  type MockWorkersRouterOptions,
} from "./helpers/mock-cf-workers-api.js";
import { CloudflareAuthUnavailableError } from "../src/cloudflare-client.js";
import {
  DEFAULT_WORKER_COMPATIBILITY_DATE,
  DELETE_WORKER_FORBIDDEN_MESSAGE,
  MAX_SECRET_VALUE_BYTES,
  MAX_STORED_MODULE_TOTAL_BYTES,
  MAX_UPLOAD_TOTAL_BYTES,
  WORKER_ACTIONS,
  WORKER_ACTION_DEFINITIONS,
  WORKER_ACTION_POLICY,
  allocateProvisionalVersionId,
  fetchLatestWorkerVersionState,
  fetchLiveWorkerSecretNames,
  assertSecretNameDoesNotLeakValue,
  assertSecretValueWithinLimit,
  fetchWorkerSubdomainSnapshot,
  formatBindingSummaryForApproval,
  isProvisionalVersionId,
  normalizeDeployVersionInput,
  normalizeRollbackDeploymentInput,
  normalizeSetSubdomainInput,
  projectUploadRuntimeSettings,
  readLegacyBoundToPinnedWorker,
  releaseUploadModules,
  requireBoundHost,
  resolveEffectivePreviewsEnabled,
  serializeWorkerBindingsForCloudflare,
  validateTargetVersionId,
  validateUploadVersionInput,
  validateWorkerBindingInputs,
  verifyPinnedWorkerIdentity,
  type StoredWorkerModule,
  type WorkerActionHost,
  type WorkerTaggedAction,
} from "../src/worker-script-actions.js";
import WORKER_SCRIPT_TYPES_CODE from "../src/worker-script-types.txt";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const SCRIPT_NAME = "billing-worker";
const WORKER_ID = "worker-uuid-1234";
const AUTHORITY = `user:cf-user-1:account:${ACCOUNT_ID}`;
const V1_UUID = "11111111-1111-4111-8111-111111111111";
const V2_UUID = "22222222-2222-4222-8222-222222222222";
const FENCE = { fence: { generation: AUTHORITY } } as const;
const GEN = { generation: AUTHORITY } as const;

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
  getAdminToken?: WorkerActionHost["getAdminToken"];
  withExclusiveWorkerMutationLock?: WorkerActionHost["withExclusiveWorkerMutationLock"];
  authority?: string;
  scriptName?: string;
  workerId?: string;
  accountId?: string | undefined;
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
  const versionIds = new ProvisionalIds<string>(storage.kv, {
    namespace: "WorkerVersions",
    isProvisional: isProvisionalVersionId,
  });
  let currentAuthority = options?.authority ?? AUTHORITY;
  const pendingSecrets = new Map<string, string>();
  let secretSeq = 0;
  function stageSecret(text: string): { secretHandle: string; secretLength: number } {
    const secretHandle = `test-secret-${++secretSeq}`;
    const secretLength = assertSecretValueWithinLimit(text);
    pendingSecrets.set(secretHandle, text);
    return { secretHandle, secretLength };
  }
  const host: WorkerActionHost = {
    accountId: options && "accountId" in options ? options.accountId : ACCOUNT_ID,
    scriptName: options?.scriptName ?? SCRIPT_NAME,
    ...(options?.workerId ? { workerId: options.workerId } : {}),
    files,
    versionIds,
    getToken: options?.getToken ?? (async () => "oauth-token"),
    ...(options?.getAdminToken ? { getAdminToken: options.getAdminToken } : {}),
    ...(options?.withExclusiveWorkerMutationLock
      ? { withExclusiveWorkerMutationLock: options.withExclusiveWorkerMutationLock }
      : {}),
    getAuthority: async () => currentAuthority,
    getGrantedScopes: async () => [
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ],
    storePendingSecret: async (handle, value) => {
      pendingSecrets.set(handle, value);
    },
    readPendingSecret: async (handle) => pendingSecrets.get(handle),

    deletePendingSecret: async (handle) => {
      pendingSecrets.delete(handle);
    },
  };
  const submitted: Array<{ id: number; description: ActionDescription }> = [];
  const queue = {
    async submitAction(id: number, description: ActionDescription) {
      submitted.push({ id, description });
    },
  } as Parameters<ReturnType<typeof WORKER_ACTIONS.bind>["submit"]>[0];
  const bound = WORKER_ACTIONS.bind(journal, host);

  async function applyWithCleanup(id: number, generation = currentAuthority) {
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
      contentType: mod.contentType,
      file,
      ...(mod.preview !== undefined ? { preview: mod.preview } : {}),
    });
  }
  return {
    mainModule: validated.mainModule,
    modules: storedModules,
    totalBytes: validated.totalBytes,
    keepBindings: validated.keepBindings,
  };
}

function stubWorkersRouter(options: MockWorkersRouterOptions) {
  const mockFetch = vi.fn(createMockWorkersRouter(options));
  vi.stubGlobal("fetch", mockFetch);
  return mockFetch;
}

function stubSingleWorker(
  worker: Omit<MockWorkerConfig, "scriptName"> & { scriptName?: string },
  extra?: Omit<MockWorkersRouterOptions, "workers">,
) {
  return stubWorkersRouter({
    ...extra,
    workers: [{ scriptName: SCRIPT_NAME, ...worker }],
  });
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

  it("keeps uploadVersion pending on pre-dispatch auth/429 failures, retains blobs, then applies and releases blobs", async () => {
    let tokenAvailable = false;
    let rateLimited = true;
    const h = createHarness({
      getToken: async () => {
        if (!tokenAvailable) {
          throw new CloudflareAuthUnavailableError("OAuth refresh temporarily unavailable");
        }
        return "oauth-token-live";
      },
    });
    let uploadedMetadata: Record<string, unknown> | undefined;
    stubSingleWorker({
      subdomain: { enabled: false, previews_enabled: false },
      versions: [{ id: V1_UUID, number: 1 }],
      onPostVersions: async (ctx) => {
        if (rateLimited) {
          rateLimited = false;
          return cfErr(429, "Rate limited", 971);
        }
        uploadedMetadata = (await readMockVersionUpload(ctx)).metadata;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });

    const upload = await captureUploadPayload(h.files);
    const id = await h.bound.submit(
      h.queue,
      "uploadVersion",
      {
        ...upload,
        autoApproved: true,
        baseline: { latestVersionId: V1_UUID, subdomainEnabled: false, previewsEnabled: false },
      },
      FENCE,
    );
    const fileRef = upload.modules[0]!.file;

    await expect(h.applyWithCleanup(id)).rejects.toThrow(/unavailable/i);
    expect(h.journal.get(id)?.state).toBe("pending");
    expect(await h.files.read(fileRef)).toBeInstanceOf(Uint8Array);

    tokenAvailable = true;
    await expect(h.applyWithCleanup(id)).rejects.toThrow(/rate limit/i);
    expect(h.journal.get(id)?.state).toBe("pending");
    expect(await h.files.read(fileRef)).toBeInstanceOf(Uint8Array);

    await h.applyWithCleanup(id);
    expect(h.journal.wasApplied(id)).toBe(true);
    expect(uploadedMetadata?.["main_module"]).toBe("index.js");
    expect(uploadedMetadata?.["keep_bindings"]).toEqual([
      "secret_text",
      "secret_key",
      "plain_text",
      "json",
    ]);
    await expect(h.files.read(fileRef)).rejects.toThrow();
  });

  it("releases ActionFileStore blobs on uploadVersion reject", async () => {
    const h = createHarness();
    const upload = await captureUploadPayload(h.files);
    const id = await h.bound.submit(
      h.queue,
      "uploadVersion",
      { ...upload, autoApproved: true },
      FENCE,
    );
    const fileRef = upload.modules[0]!.file;

    await h.bound.reject(id);
    await expect(h.files.read(fileRef)).rejects.toThrow();
  });

  it("fails closed when auto-approved uploadVersion sees previews enabled or indeterminate at apply time", async () => {
    const h = createHarness();
    stubSingleWorker({
      subdomain: { enabled: true, previews_enabled: true },
      versions: [{ id: V1_UUID, number: 1 }],
    });
    const upload = await captureUploadPayload(h.files);
    const id = await h.bound.submit(
      h.queue,
      "uploadVersion",
      {
        ...upload,
        autoApproved: true,
        baseline: { latestVersionId: V1_UUID, subdomainEnabled: false, previewsEnabled: false },
      },
      FENCE,
    );

    await expect(h.applyWithCleanup(id)).rejects.toThrow(
      /workers\.dev preview URLs are enabled or unknown/i,
    );
    expect(h.journal.get(id)?.state).toBe("failed");
  });

  it("fails closed when live latestVersionId drifted after approval", async () => {
    const h = createHarness();
    stubSingleWorker({
      subdomain: { enabled: false, previews_enabled: false },
      versions: [{ id: V2_UUID, number: 2 }],
    });
    const upload = await captureUploadPayload(h.files);
    const id = await h.bound.submit(
      h.queue,
      "uploadVersionConfig",
      {
        ...upload,
        autoApproved: false,
        baseline: { latestVersionId: V1_UUID, subdomainEnabled: false, previewsEnabled: false },
      },
      FENCE,
    );

    await expect(h.applyWithCleanup(id)).rejects.toThrow(/latest version changed after approval/i);
    expect(h.journal.get(id)?.state).toBe("failed");
  });

  it("falls back to modern JSON POST /workers/workers/:id/versions on 0-version Worker 404 and rejects alias", async () => {
    const h = createHarness({ workerId: WORKER_ID });
    let modernBody: Record<string, unknown> | undefined;
    stubSingleWorker({
      workerId: WORKER_ID,
      subdomain: { enabled: false, previews_enabled: false },
      versions: [],
      onPostVersions: async (ctx, isModern) => {
        if (!isModern) return cfNotFound("script not found");
        modernBody = await ctx.json();
        return cfOk({ id: V1_UUID, number: 1 });
      },
    });

    const uploadWithAlias = await captureUploadPayload(h.files);
    const aliasId = await h.bound.submit(
      h.queue,
      "uploadVersionConfig",
      {
        ...uploadWithAlias,
        alias: "pr-1",
        isZeroVersion: true,
        autoApproved: false,
        baseline: { latestVersionId: null },
      },
      FENCE,
    );
    await expect(h.applyWithCleanup(aliasId)).rejects.toThrow(
      /cannot set "alias" on the first upload/i,
    );

    const upload = await captureUploadPayload(h.files);
    const id = await h.bound.submit(
      h.queue,
      "uploadVersionConfig",
      {
        ...upload,
        compatibilityDate: DEFAULT_WORKER_COMPATIBILITY_DATE,
        isZeroVersion: true,
        autoApproved: false,
        baseline: { latestVersionId: null },
      },
      FENCE,
    );
    await h.applyWithCleanup(id);
    expect(h.journal.wasApplied(id)).toBe(true);
    expect(modernBody?.["main_module"]).toBe("index.js");
    expect(modernBody?.["compatibility_date"]).toBe(DEFAULT_WORKER_COMPATIBILITY_DATE);
  });

  it("refreshes OAuth token once on 401 and surfaces ActionOutcomeUnknownError on 500 after dispatch", async () => {
    let tokenCalls = 0;
    const h = createHarness({
      getToken: async (opts) => {
        tokenCalls++;
        return opts?.forceRefresh ? "fresh-token" : "stale-token";
      },
    });
    let authHeaderSeen: string | null = null;
    stubSingleWorker({
      subdomain: { enabled: false, previews_enabled: false },
      versions: [{ id: V1_UUID, number: 1 }],
      onPostVersions: (ctx) => {
        authHeaderSeen = ctx.req.headers.get("authorization");
        if (authHeaderSeen === "Bearer stale-token") {
          return cfErr(401, "Authentication error", 10000);
        }
        return cfErr(500, "Internal error", 10001);
      },
    });

    const upload = await captureUploadPayload(h.files);
    const id = await h.bound.submit(
      h.queue,
      "uploadVersionConfig",
      {
        ...upload,
        autoApproved: false,
        baseline: { latestVersionId: V1_UUID },
      },
      FENCE,
    );
    await expect(h.applyWithCleanup(id)).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
    expect(tokenCalls).toBe(2);
    expect(authHeaderSeen).toBe("Bearer fresh-token");
    expect(h.journal.get(id)?.state).toBe("failed");
  });

  it("executes deployVersion and rollbackDeployment with percentage split payloads", async () => {
    const h = createHarness();
    const deployedBodies: unknown[] = [];
    stubSingleWorker({
      deployments: [{ id: "dep-0", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
      versions: [
        { id: V1_UUID, number: 1 },
        { id: V2_UUID, number: 2 },
      ],
      onPostDeployments: async (ctx) => {
        deployedBodies.push(await ctx.json());
        return cfOk({ id: "33333333-3333-4333-8333-333333333333" });
      },
    });

    const deployId = await h.bound.submit(
      h.queue,
      "deployVersion",
      {
        ...normalizeDeployVersionInput({
          versions: [
            { versionId: V1_UUID, percentage: 80 },
            { versionId: V2_UUID, percentage: 20 },
          ],
          message: "Canary 20%",
        }),
        baseline: { activeDeploymentId: "dep-0" },
      },
      FENCE,
    );
    await h.applyWithCleanup(deployId);
    expect(deployedBodies[0]).toEqual({
      strategy: "percentage",
      versions: [
        { version_id: V1_UUID, percentage: 80 },
        { version_id: V2_UUID, percentage: 20 },
      ],
      annotations: { "workers/message": "Canary 20%" },
    });

    const resolvedDepCard = JSON.stringify(h.submitted.find((s) => s.id === deployId)?.description);
    expect(resolvedDepCard).toContain(`${V1_UUID} (80%)`);
    expect(resolvedDepCard).toContain(`${V2_UUID} (20%)`);

    const rollbackId = await h.bound.submit(
      h.queue,
      "rollbackDeployment",
      {
        ...normalizeRollbackDeploymentInput({ versionId: V1_UUID, message: "Revert canary" }),
        baseline: { activeDeploymentId: "dep-0" },
      },
      FENCE,
    );
    const rbCard = JSON.stringify(h.submitted.find((s) => s.id === rollbackId)?.description);
    expect(rbCard).toContain(V1_UUID);
    await h.applyWithCleanup(rollbackId);
    expect(deployedBodies[1]).toEqual({
      strategy: "percentage",
      versions: [{ version_id: V1_UUID, percentage: 100 }],
      annotations: { "workers/message": "Revert canary" },
    });
  });

  it("validates setSubdomain approval card and turns 404 on 0-version Worker into ActionApplyError", async () => {
    const h = createHarness();
    stubSingleWorker({
      subdomain: { enabled: false, previews_enabled: false },
      onPostSubdomain: () => cfNotFound("script not found"),
    });

    const id = await h.bound.submit(
      h.queue,
      "setSubdomain",
      {
        ...normalizeSetSubdomainInput({ enabled: true, previewsEnabled: true }, SCRIPT_NAME),
        effectivePreviewsEnabled: true,
        baseline: { subdomainEnabled: false, previewsEnabled: false },
      },
      FENCE,
    );
    expect(h.submitted[0]?.description.description).toMatch(/Version URLs/i);
    await expect(h.applyWithCleanup(id)).rejects.toThrow(/has no uploaded script version yet/i);
  });

  it("redacts putSecret values from approval cards, rejects binding type conflicts, and URL-encodes deleteSecret", async () => {
    const h = createHarness({ workerId: WORKER_ID });
    const secretValue = "super-sensitive-api-key-999";
    const { secretHandle, secretLength } = h.stageSecret(secretValue);
    let deletedPath: string | undefined;
    let deletedQuery: string | undefined;
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [],
      secrets: [{ name: "KEY/WITH SPACE", type: "secret_text" }],
      settings: {
        bindings: [{ name: "CONFLICT_VAR", type: "plain_text", text: "hi" }],
      },
      onDeleteSecret: (ctx) => {
        deletedPath = ctx.url.pathname;
        deletedQuery = ctx.url.search;
        return cfOk(null);
      },
    });

    const conflictId = await h.bound.submit(
      h.queue,
      "putSecret",
      {
        name: "CONFLICT_VAR",
        secretHandle,
        secretLength,
        baseline: { latestVersionId: null },
      },
      FENCE,
    );
    const cardJson = JSON.stringify(h.submitted[0]?.description);
    expect(cardJson).not.toContain(secretValue);
    expect(cardJson).toContain(`[redacted, ${secretLength} bytes]`);
    expect(h.submitted[0]?.description.descriptionIsComplete).not.toBe(true);

    await expect(h.applyWithCleanup(conflictId)).rejects.toThrow(
      /binding of type "plain_text" with the same name already exists/i,
    );
    expect(h.pendingSecrets.has(secretHandle)).toBe(false);

    const delId = await h.bound.submit(
      h.queue,
      "deleteSecret",
      { name: "KEY/WITH SPACE", baseline: { secretNames: ["KEY/WITH SPACE"] } },
      FENCE,
    );
    await h.applyWithCleanup(delId);
    expect(deletedPath).toContain("KEY%2FWITH%20SPACE");
    expect(deletedQuery).toContain("url_encoded=true");

    // Thread #18: UTF-8 multi-byte secret reports byte length in approval card
    const utf8Secret = h.stageSecret("caf\u00e9");
    expect(utf8Secret.secretLength).toBe(5);
    await h.bound.submit(
      h.queue,
      "putSecret",
      {
        name: "UTF8_SECRET",
        secretHandle: utf8Secret.secretHandle,
        secretLength: utf8Secret.secretLength,
        baseline: { latestVersionId: null },
      },
      FENCE,
    );
    const utf8CardJson = JSON.stringify(h.submitted.at(-1)?.description);
    expect(utf8CardJson).toContain("[redacted, 5 bytes]");
    expect(utf8CardJson).not.toContain("caf\u00e9");
  });

  it("enforces pinned-worker check, definitive 403 classification, and post-settings drift re-check on putSecret/deleteSecret", async () => {
    // Thread #16: definitive 403 permission denial on /settings fails pre-dispatch (not retryable pending)
    const h403 = createHarness({ workerId: WORKER_ID });
    const staged403 = h403.stageSecret("sk_live_perm_denied_403");
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      onGetSettings: () => cfErr(403, "Forbidden", 9109),
    });
    const id403 = await h403.bound.submit(
      h403.queue,
      "putSecret",
      {
        name: "DENIED_SECRET",
        secretHandle: staged403.secretHandle,
        secretLength: staged403.secretLength,
        baseline: { latestVersionId: V1_UUID },
      },
      FENCE,
    );
    await expect(h403.applyWithCleanup(id403)).rejects.toThrow(/kind=missing_permission/i);
    expect(h403.journal.get(id403)?.state).toBe("failed");
    expect(h403.pendingSecrets.has(staged403.secretHandle)).toBe(false);

    // Thread #6 & #20: concurrent rotation between /settings and PUT triggers post-settings drift abort before PUT
    const hDrift = createHarness({ workerId: WORKER_ID });
    const stagedDrift = hDrift.stageSecret("sk_live_drift_check_999");
    let putCalled = false;
    let versionListCalls = 0;
    const driftVersions = [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }];
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: driftVersions,
      settings: { bindings: [] },
      onGetSettings: () => {
        // Simulate a concurrent secret rotation deploying V2 right after /settings starts
        driftVersions.unshift({
          id: V2_UUID,
          number: 2,
          created_on: "2026-01-16T00:00:00Z",
        });
        return cfOk({ bindings: [] });
      },
      onGetVersions: (_ctx, isModern) => {
        versionListCalls++;
        return isModern ? cfOk(driftVersions) : cfOk({ items: driftVersions });
      },
      onPutSecret: () => {
        putCalled = true;
        return cfOk({ name: "ROTATED_SECRET", type: "secret_text" });
      },
    });
    const idDrift = await hDrift.bound.submit(
      hDrift.queue,
      "putSecret",
      {
        name: "ROTATED_SECRET",
        secretHandle: stagedDrift.secretHandle,
        secretLength: stagedDrift.secretLength,
        baseline: { latestVersionId: V1_UUID },
      },
      FENCE,
    );
    await expect(hDrift.applyWithCleanup(idDrift)).rejects.toThrow(/latest version changed/i);
    expect(putCalled).toBe(false);
    expect(versionListCalls).toBeGreaterThanOrEqual(2);
    expect(hDrift.pendingSecrets.has(stagedDrift.secretHandle)).toBe(false);

    // Thread #6: pinned worker rename before deleteSecret dispatch fails closed before DELETE
    const hRename = createHarness({ workerId: WORKER_ID });
    let deleteCalled = false;
    stubSingleWorker({
      workerId: WORKER_ID,
      scriptName: SCRIPT_NAME,
      secrets: [{ name: "OLD_SECRET", type: "secret_text" }],
      onGetWorker: () =>
        cfOk({
          id: WORKER_ID,
          name: "renamed-worker",
          created_on: "2026-01-01T00:00:00Z",
          updated_on: "2026-01-02T00:00:00Z",
        }),
      onDeleteSecret: () => {
        deleteCalled = true;
        return cfOk({});
      },
    });
    const idRename = await hRename.bound.submit(
      hRename.queue,
      "deleteSecret",
      { name: "OLD_SECRET", baseline: { secretNames: ["OLD_SECRET"] } },
      FENCE,
    );
    await expect(hRename.applyWithCleanup(idRename)).rejects.toThrow(/pinned identity/i);
    expect(deleteCalled).toBe(false);
  });

  it("pins deleteScript to modern DELETE /workers/workers/:id when workerId is bound and maps 403", async () => {
    const h = createHarness({ workerId: WORKER_ID });
    const deletePaths: string[] = [];
    stubSingleWorker({
      workerId: WORKER_ID,
      onDeleteScript: (ctx) => {
        deletePaths.push(ctx.pathname);
        return cfOk(null);
      },
    });
    const id = await h.bound.submit(h.queue, "deleteScript", {}, FENCE);
    await h.applyWithCleanup(id);
    expect(deletePaths).toEqual([`/client/v4/accounts/${ACCOUNT_ID}/workers/workers/${WORKER_ID}`]);

    const legacyHarness = createHarness();
    const legacyPaths: string[] = [];
    stubSingleWorker({
      onDeleteScript: (ctx) => {
        legacyPaths.push(ctx.pathname);
        return cfOk(null);
      },
    });
    const legacyId = await legacyHarness.bound.submit(legacyHarness.queue, "deleteScript", {}, FENCE);
    await legacyHarness.applyWithCleanup(legacyId);
    expect(legacyPaths).toEqual([`/client/v4/accounts/${ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}`]);

    stubSingleWorker({
      workerId: WORKER_ID,
      onDeleteScript: () => cfErr(403, "Forbidden", 9109),
    });
    const id403 = await h.bound.submit(h.queue, "deleteScript", {}, FENCE);
    await expect(h.applyWithCleanup(id403)).rejects.toThrow(DELETE_WORKER_FORBIDDEN_MESSAGE);
  });

  it("validates uploads, bindings, secrets, UUIDs, pinned worker identity, subdomain fallback, and runtime projection", async () => {
    expect(() => requireBoundHost(createHarness({ accountId: undefined }).host)).toThrow(
      /has not been created yet/i,
    );
    expect(() => assertSecretValueWithinLimit("")).toThrow(/non-empty/i);
    expect(() => assertSecretValueWithinLimit("x".repeat(MAX_SECRET_VALUE_BYTES + 1))).toThrow(
      /5 KB/i,
    );
    // Thread #14: unpaired UTF-16 surrogates are rejected without echoing the secret
    const badSurrogate = "secret_\uD800_tail";
    try {
      assertSecretValueWithinLimit(badSurrogate);
      expect.unreachable("expected surrogate rejection");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toMatch(/unpaired surrogates/i);
      expect(msg).not.toContain("secret_");
      expect(msg).not.toContain("_tail");
    }
    // Thread #2: secret name containing/equal to value is rejected without echoing either
    const leakedVal = "sk_live_copied_into_name_123";
    try {
      assertSecretNameDoesNotLeakValue(leakedVal, leakedVal);
      expect.unreachable("expected secret-name leak rejection");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toMatch(/cannot contain the secret value/i);
      expect(msg).not.toContain(leakedVal);
    }
    expect(() => validateTargetVersionId("latest")).toThrow(/full version UUID/i);
    expect(validateTargetVersionId(V1_UUID.toUpperCase())).toBe(V1_UUID);

    expect(() =>
      validateWorkerBindingInputs([{ name: "API_KEY", type: "secret_text" } as never]),
    ).toThrow(/secret_text/i);
    expect(
      serializeWorkerBindingsForCloudflare([
        { name: "DB", type: "d1", id: "d1-uuid" },
        { name: "CFG", type: "plain_text", text: "v" },
      ]),
    ).toEqual([
      { name: "DB", type: "d1", database_id: "d1-uuid" },
      { name: "CFG", type: "plain_text", text: "v" },
    ]);

    expect(() =>
      validateUploadVersionInput(
        {
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          settings: JSON.parse('{"__proto__":{"polluted":true}}') as never,
        },
        SCRIPT_NAME,
      ),
    ).toThrow(/forbidden property key/i);
    expect(() =>
      validateUploadVersionInput(
        {
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          settings: {
            bindings: [{ name: "LEAK", type: "secret_text", text: "injected" }],
          } as never,
        },
        SCRIPT_NAME,
      ),
    ).toThrow(/Unsupported settings key "bindings"/);
    expect(() =>
      validateUploadVersionInput(
        {
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          settings: {
            modules: [{ name: "index.js", content_type: "text/javascript", content_base64: "" }],
          } as never,
        },
        SCRIPT_NAME,
      ),
    ).toThrow(/Unsupported settings key "modules"/);
    expect(() =>
      validateUploadVersionInput(
        {
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          settings: { compatibility_date: "2026-01-01" },
        },
        SCRIPT_NAME,
      ),
    ).toThrow(/pass top-level "compatibilityDate" instead/);

    // Allowed settings overrides render their values on the approval card
    const settingsHarness = createHarness();
    const settingsMod = await settingsHarness.files.capture(
      new TextEncoder().encode("export default {};"),
    );
    await settingsHarness.bound.submit(
      settingsHarness.queue,
      "uploadVersionConfig",
      {
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            contentType: "application/javascript+module",
            file: settingsMod,
            preview: "export default {};",
          },
        ],
        totalBytes: 18,
        keepBindings: true,
        settings: { limits: { cpu_ms: 50 } },
        autoApproved: false,
      },
      FENCE,
    );
    const settingsDesc = JSON.stringify(settingsHarness.submitted[0]?.description);
    expect(settingsDesc).toContain("Setting limits");
    expect(settingsDesc).toContain("cpu_ms");
    expect(settingsDesc).toContain("50");

    expect(() =>
      normalizeDeployVersionInput({
        versions: [
          { versionId: V1_UUID, percentage: 60 },
          { versionId: V2_UUID, percentage: 30 },
        ],
      }),
    ).toThrow(/must sum to 100/i);

    expect(() =>
      normalizeSetSubdomainInput({ enabled: true, previewsEnabled: true }, "a".repeat(55)),
    ).toThrow(/54/);

    // Pinned worker identity & fail-closed subdomain snapshot
    const h = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      workerExtra: { name: "renamed-worker" },
      subdomain: { enabled: true },
    });
    const bound = requireBoundHost(h.host);
    await expect(verifyPinnedWorkerIdentity(bound)).rejects.toThrow(
      /no longer matches its pinned identity/i,
    );

    // Modern worker with omitted previews_enabled + 404 legacy subdomain => indeterminate (fail-closed)
    stubSingleWorker({
      workerId: WORKER_ID,
      workerExtra: {
        created_on: "2026-01-01T00:00:00Z",
        updated_on: "2026-01-01T00:00:00Z",
      },
      subdomain: { enabled: true },
      onGetSubdomain: () => cfNotFound("no legacy subdomain"),
    });
    const sub = await fetchWorkerSubdomainSnapshot(bound);
    expect(sub.enabled).toBe(true);
    expect(sub.previewsEnabledIndeterminate).toBe(true);
    expect(resolveEffectivePreviewsEnabled(sub)).toBeNull();

    // Pinned read detects mid-flight worker updated_on change
    let readCount = 0;
    stubSingleWorker({
      workerId: WORKER_ID,
      onGetWorker: () =>
        cfOk({
          id: WORKER_ID,
          name: SCRIPT_NAME,
          created_on: "2026-01-01T00:00:00Z",
          updated_on: readCount++ === 0 ? "2026-01-01T00:00:00Z" : "2026-01-02T00:00:00Z",
        }),
    });
    await expect(readLegacyBoundToPinnedWorker(bound, async () => "ok")).rejects.toThrow(
      /changed while reading its live state/i,
    );

    // Runtime settings projection carries forward live settings and flags changed/cleared/unmodeled keys
    const validated = validateUploadVersionInput({
      mainModule: "index.js",
      modules: [{ filename: "index.js", content: "export default {};" }],
      compatibilityDate: "2026-02-01",
      compatibilityFlags: [],
    });
    const proj = projectUploadRuntimeSettings(
      {
        compatibility_date: "2026-01-01",
        compatibility_flags: ["nodejs_compat"],
        limits: { cpu_ms: 50 },
        unknown_future_setting: { x: 1 },
      },
      validated,
    );
    expect(proj.outgoingSettings["limits"]).toEqual({ cpu_ms: 50 });
    expect(proj.outgoingSettings["compatibility_date"]).toBe("2026-02-01");
    expect(proj.runtimeChangedKeys).toContain("compatibility_date");
    expect(proj.clearedRuntimeKeys).toContain("compatibility_flags");
    expect(proj.unmodeledDroppedKeys).toEqual(["unknown_future_setting"]);

    // Verify fence enforcement works
    const h2 = createHarness();
    const upload = await captureUploadPayload(h2.files);
    const id = await h2.bound.submit(
      h2.queue,
      "uploadVersion",
      { ...upload, autoApproved: false },
      FENCE,
    );
    await expect(h2.bound.apply(id, { generation: "stale-authority" })).rejects.toThrow(
      /different|authority|approved/i,
    );
    await h2.bound.apply(id, GEN).catch(() => {});
  });

  it("applies field normalization, partial limits merge, empty outgoingSettings persistence, and literal plain_text values", async () => {
    // Reordered compatibilityFlags match set-wise and are not marked changed
    const sameFlags = projectUploadRuntimeSettings(
      { compatibility_flags: ["nodejs_compat", "streams_enable_constructors"], limits: { cpu_ms: 50, subrequests: 100 } },
      validateUploadVersionInput({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default {};" }],
        compatibilityFlags: ["streams_enable_constructors", "nodejs_compat"],
        settings: { limits: { cpu_ms: 25 } },
      }),
    );
    expect(sameFlags.runtimeChangedKeys).toEqual(["limits"]);
    expect(sameFlags.outgoingSettings["limits"]).toEqual({ cpu_ms: 25, subrequests: 100 });

    // Clearing the last carried setting leaves outgoingSettings as {} (empty object, not undefined)
    const clearedLast = projectUploadRuntimeSettings(
      { limits: { cpu_ms: 50 } },
      validateUploadVersionInput({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default {};" }],
        settings: { limits: null },
      }),
    );
    expect(clearedLast.clearedRuntimeKeys).toEqual(["limits"]);
    expect(clearedLast.outgoingSettings).toEqual({});

    // Clearing the last carried setting sends no limits in multipart metadata even when raw payload had no settings
    const h = createHarness({ workerId: WORKER_ID });
    let capturedMeta: Record<string, unknown> | undefined;
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        capturedMeta = parsed.metadata;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const upload = await captureUploadPayload(h.files);
    const id = await h.bound.submit(
      h.queue,
      "uploadVersionConfig",
      {
        ...upload,
        bindings: [{ name: "PLAIN_VAR", type: "plain_text", text: "sensitive-plain-value" }],
        settings: { limits: { cpu_ms: 50 } },
        outgoingSettings: {},
        autoApproved: false,
        baseline: { latestVersionId: V1_UUID },
      },
      FENCE,
    );
    // #1452.6: uploadVersion approval cards honor compiled writeOnlyRedaction for plain_text bindings
    const uploadCardJson = JSON.stringify(h.submitted.find((s) => s.id === id)?.description);
    expect(uploadCardJson).not.toContain("sensitive-plain-value");
    expect(uploadCardJson).toContain("[redacted, 21 bytes]");
    await h.applyWithCleanup(id);
    expect(capturedMeta?.["limits"]).toBeUndefined();

    // plain_text preserves empty string and leading/trailing whitespace
    const validatedBindings = validateWorkerBindingInputs([
      { name: "EMPTY_VAR", type: "plain_text", text: "" },
      { name: "SPACED_VAR", type: "plain_text", text: "  keep-spaces  " },
    ]);
    expect(validatedBindings).toEqual([
      { name: "EMPTY_VAR", type: "plain_text", text: "" },
      { name: "SPACED_VAR", type: "plain_text", text: "  keep-spaces  " },
    ]);
    expect(formatBindingSummaryForApproval({ name: "API", type: "service", service: "auth-svc", entrypoint: "Rpc" })).toBe(
      "API (service: auth-svc#Rpc)",
    );
    expect(formatBindingSummaryForApproval({ name: "DO_NS", type: "durable_object_namespace", namespace_id: "ns-1" })).toBe(
      "DO_NS (durable_object_namespace: [ns-1])",
    );
  });

  it("keeps setSubdomain card and outgoing previews_enabled aligned and resolves provisional upload IDs for deploy/rollback", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    let deployBody: Record<string, unknown> | undefined;
    const h = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      subdomain: { enabled: true, previews_enabled: false },
      versions: [{ id: V1_UUID, number: 1 }],
      onPostSubdomain: async (ctx) => {
        const body = (await ctx.json()) as Record<string, unknown>;
        sentBodies.push(body);
        return cfOk(body);
      },
      onPostVersions: async () => cfOk({ id: V2_UUID, number: 2 }),
        onPostDeployments: async (ctx) => {
          deployBody = (await ctx.json()) as Record<string, unknown>;
          return cfOk({ id: V2_UUID, versions: [{ version_id: V2_UUID, percentage: 100 }] });
        },
    });

    // Omitting previewsEnabled with effectivePreviewsEnabled=false explicitly sends previews_enabled: false
    const subId = await h.bound.submit(
      h.queue,
      "setSubdomain",
      {
        enabled: true,
        effectivePreviewsEnabled: false,
        baseline: { subdomainEnabled: true, previewsEnabled: false },
      },
      FENCE,
    );
    await h.applyWithCleanup(subId);
    expect(sentBodies[0]).toEqual({ enabled: true, previews_enabled: false });

    // Provisional uploadVersion ID resolves to real version UUID in chained deployVersion
    const provId = allocateProvisionalVersionId(h.host.versionIds!);
    const upload = await captureUploadPayload(h.files);
    const upId = await h.bound.submit(
      h.queue,
      "uploadVersion",
      {
        ...upload,
        provisionalVersionId: provId,
        autoApproved: false,
        baseline: { latestVersionId: V1_UUID },
      },
      FENCE,
    );
    const depId = await h.bound.submit(
      h.queue,
      "deployVersion",
      {
        versions: [{ versionId: provId, percentage: 100 }],
        baseline: {},
      },
      FENCE,
    );
    // #1451.3: full UUIDs and explicit upload-handle substitution appear on approval cards
    const depCardJson = JSON.stringify(h.submitted.find((s) => s.id === depId)?.description);
    expect(depCardJson).toContain(`${provId} (substitutes the uploaded version ID on apply)`);
    await h.applyWithCleanup(upId);
    expect(h.host.versionIds!.resolve(provId)).toBe(V2_UUID);
    await h.applyWithCleanup(depId);
    expect(deployBody?.["versions"]).toEqual([{ version_id: V2_UUID, percentage: 100 }]);
    // #1451.5 & #1451.6: missing version id is unknown (not empty) and omitted /secrets result is null
    const hUnknown = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ number: 1 } as unknown as { id: string; number: number }],
      onGetSecrets: () => cfOk(undefined),
    });
    expect(await fetchLatestWorkerVersionState(requireBoundHost(hUnknown.host))).toEqual({
      status: "unknown",
    });
    expect(await fetchLiveWorkerSecretNames(requireBoundHost(hUnknown.host))).toBeNull();
  });

  it("enforces Admin token check on deleteScript and refuses modern JSON fallback for non-zero-version 404", async () => {
    let adminChecks = 0;
    const h = createHarness({
      workerId: WORKER_ID,
      getAdminToken: async () => {
        adminChecks += 1;
        throw new CloudflareAuthUnavailableError("Workers Admin permission required");
      },
    });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      onPostVersions: async () => cfNotFound("transient legacy 404"),
    });

    // deleteScript requires Admin token (not just editor getToken)
    const delId = await h.bound.submit(h.queue, "deleteScript", {}, FENCE);
    await expect(h.applyWithCleanup(delId)).rejects.toThrow(/Workers Admin permission/);
    expect(adminChecks).toBe(1);

    // Non-zero-version Worker (isZeroVersion omitted/false) must NOT fall back to modern JSON POST on 404
    const upload = await captureUploadPayload(h.files);
    const upId = await h.bound.submit(
      h.queue,
      "uploadVersion",
      {
        ...upload,
        autoApproved: false,
        baseline: { latestVersionId: V1_UUID },
      },
      FENCE,
    );
    await expect(h.applyWithCleanup(upId)).rejects.toThrow(/404|not found/i);

    // Thread 4: setSubdomain awaits decision
    expect(WORKER_ACTION_DEFINITIONS.setSubdomain.delivery).toBe("await-decision");

    // Thread 7: requiredSubkeys enforced on non-empty object overrides
    const validatedBad = validateUploadVersionInput(
      {
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default {};" }],
        settings: { cache_options: { cross_version_cache: true } },
      },
      SCRIPT_NAME,
    );
    expect(() => projectUploadRuntimeSettings({}, validatedBad)).toThrow(
      /Runtime setting "cache_options" requires "enabled"/,
    );
    const validatedGood = validateUploadVersionInput(
      {
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default {};" }],
        settings: { cache_options: { enabled: true, cross_version_cache: true } },
      },
      SCRIPT_NAME,
    );
    expect(projectUploadRuntimeSettings({}, validatedGood).outgoingSettings["cache_options"]).toEqual({
      enabled: true,
      cross_version_cache: true,
    });

    // Thread 3: 0-version upload 404 probe classifies transient 503 as retryable (not ActionOutcomeUnknownError) and retains files; empty versions falls back to modern JSON
    let versionsCalls = 0;
    let modernPosts = 0;
    const h0 = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [],
      onGetVersions: async (_ctx, isModern) => {
        if (!isModern) return cfNotFound();
        versionsCalls += 1;
        // Call 1: 0-version 404 probe fails with transient 503; Call 2+: retry succeeds
        if (versionsCalls === 1) return cfErr(503, "Transient upstream 503", 10000);
        return cfOk([]);
      },
      onPostVersions: async (_ctx, isModern) => {
        if (!isModern) return cfNotFound("0-version multipart 404");
        modernPosts += 1;
        return cfOk({ id: V1_UUID, number: 1 });
      },
    });
    const up0 = await captureUploadPayload(h0.files);
    const up0Id = await h0.bound.submit(
      h0.queue,
      "uploadVersion",
      { ...up0, isZeroVersion: true, autoApproved: false, baseline: { latestVersionId: null } },
      FENCE,
    );
    let probeErr: unknown;
    try {
      await h0.bound.apply(up0Id, GEN);
    } catch (err) {
      probeErr = err;
    }
    expect(probeErr).toBeInstanceOf(Error);
    expect(probeErr).not.toBeInstanceOf(ActionOutcomeUnknownError);
    expect((await h0.files.read(up0.modules[0]!.file)).byteLength).toBeGreaterThan(0);
    // Retrying the same staged action succeeds via modern JSON fallback once GET /workers/{id}/versions returns []
    await h0.applyWithCleanup(up0Id);
    expect(modernPosts).toBe(1);

    // PR 8 Round-2 Thread 1: putSecret and deleteSecret must recheck Workers Admin via getAdminToken at apply time
    let putAdminChecks = 0;
    let putDispatched = false;
    let delAdminChecks = 0;
    let delDispatched = false;
    const hSecAdmin = createHarness({
      workerId: WORKER_ID,
      getAdminToken: async () => {
        putAdminChecks += 1;
        throw new CloudflareAuthUnavailableError("Workers Admin permission required");
      },
    });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      secrets: [{ name: "EXISTING_SEC", type: "secret_text" }],
      onPutSecret: () => {
        putDispatched = true;
        return cfOk({ name: "NEW_SEC", type: "secret_text" });
      },
      onDeleteSecret: () => {
        delDispatched = true;
        return cfOk(null);
      },
    });
    const stagedSec = hSecAdmin.stageSecret("sk_live_admin_required");
    const putSecId = await hSecAdmin.bound.submit(
      hSecAdmin.queue,
      "putSecret",
      { name: "NEW_SEC", secretHandle: stagedSec.secretHandle, secretLength: stagedSec.secretLength, baseline: { latestVersionId: V1_UUID } },
      FENCE,
    );
    await expect(hSecAdmin.applyWithCleanup(putSecId)).rejects.toThrow(/Workers Admin permission/);
    expect(putAdminChecks).toBe(1);
    expect(putDispatched).toBe(false);

    const hDelAdmin = createHarness({
      workerId: WORKER_ID,
      getAdminToken: async () => {
        delAdminChecks += 1;
        throw new CloudflareAuthUnavailableError("Workers Admin permission required");
      },
    });
    const delSecId = await hDelAdmin.bound.submit(
      hDelAdmin.queue,
      "deleteSecret",
      { name: "EXISTING_SEC", baseline: { secretNames: ["EXISTING_SEC"] } },
      FENCE,
    );
    await expect(hDelAdmin.applyWithCleanup(delSecId)).rejects.toThrow(/Workers Admin permission/);
    expect(delAdminChecks).toBe(1);
    expect(delDispatched).toBe(false);

    // PR 8 Round-2 Thread 4: assertSecretNameDoesNotLeakValue compares supplied name, not JSON key "name"
    expect(() => assertSecretNameDoesNotLeakValue("SERVICE_MODE", "am")).not.toThrow();
    expect(() => assertSecretNameDoesNotLeakValue("MY_val_KEY", "val")).toThrow(/cannot contain the secret value/);
    expect(() => assertSecretNameDoesNotLeakValue("ESC_a\\nb_KEY", "a\nb")).toThrow(/cannot contain the secret value/);
  });
});
