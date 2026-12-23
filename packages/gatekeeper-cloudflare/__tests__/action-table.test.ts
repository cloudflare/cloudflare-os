import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionApplyError, ActionJournal, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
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
import { obsContext } from "../src/observability.js";
import { withWorkerMutationLock } from "../src/gatekeepers/shared.js";
import {
  DEFAULT_WORKER_COMPATIBILITY_DATE,
  DELETE_WORKER_FORBIDDEN_MESSAGE,
  MAX_STORED_MODULE_TOTAL_BYTES,
  MAX_UPLOAD_TOTAL_BYTES,
  UPLOAD_MULTIPART_SPEC,
  WORKER_ACTIONS,
  WORKER_ACTION_DEFINITIONS,
  WORKER_ACTION_POLICY,
  alignDeploymentVersionOrder,
  allocateProvisionalVersionId,
  assertMatchingVersionId,
  assertNoTargetVersionMigrations,
  buildWorkerUploadMetadata,
  captureLiveBaseline,
  collectLiveSecretNames,
  fingerprintRedactedSettings,
  extractLegacyVersionResources,
  extractLiveContainers,
  extractLiveRuntimeSettings,
  extractLiveWorkerExports,
  extractVerifiedBindings,
  fetchActiveDeploymentId,
  fetchDeployableLiveVersions,
  fetchFirstRolloutModernVersions,
  fetchLatestWorkerVersionState,
  fetchLiveWorkerSecretNames,
  fetchLiveWorkerVersionsPage,
  fetchUploadVersionWindowImpact,
  isModernWorkerVersionsListEmpty,
  fetchWorkerSubdomainSnapshot,
  formatBindingSummaryForApproval,
  inferModuleContentType,
  isProvisionalVersionId,
  mapBindingSummaries,
  mergeLiveRuntimeSource,
  normalizeDeployVersionInput,
  normalizeRollbackDeploymentInput,
  normalizeSetSubdomainInput,
  projectUploadRuntimeSettings,
  selectVersionBindingsRaw,
  readLegacyBoundToPinnedWorker,
  releaseUploadModules,
  requireBoundHost,
  resolveCreatedWorkerActionFence,
  resolveDisplacedRetentionVersion,
  resolveDisplacedRollbackVersion,
  resolveEffectivePreviewsEnabled,
  serializeWorkerBindingsForCloudflare,
  validateCreatedWorkerReceiptReplay,
  validateTargetVersionId,
  validateUploadVersionInput,
  validateWorkerBindingInputs,
  verifyPinnedWorkerIdentity,
  type StoredWorkerModule,
  type WorkerActionHost,
  type WorkerTaggedAction,
} from "../src/worker-script-actions.js";
import WORKER_SCRIPT_TYPES_CODE from "../src/worker-script-types.txt";
import type { WorkerJsonValue } from "../src/worker-script-types.d.ts";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const SCRIPT_NAME = "billing-worker";
const WORKER_ID = "worker-uuid-1234";
const AUTHORITY = `user:cf-user-1:account:${ACCOUNT_ID}`;
const V1_UUID = "11111111-1111-4111-8111-111111111111";
const V2_UUID = "22222222-2222-4222-8222-222222222222";
const V3_UUID = "33333333-3333-4333-8333-333333333333";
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
  getEditorGrant?: WorkerActionHost["getEditorGrant"];
  getAdminGrant?: WorkerActionHost["getAdminGrant"];
  getAuthority?: WorkerActionHost["getAuthority"];
  resolveApprovedAuthority?: WorkerActionHost["resolveApprovedAuthority"];
  getGrantedScopes?: WorkerActionHost["getGrantedScopes"];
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
  const host: WorkerActionHost = {
    accountId: options && "accountId" in options ? options.accountId : ACCOUNT_ID,
    scriptName: options?.scriptName ?? SCRIPT_NAME,
    ...(options?.workerId ? { workerId: options.workerId } : {}),
    files,
    versionIds,
    getToken: options?.getToken ?? (async () => "oauth-token"),
    ...(options?.getAdminToken ? { getAdminToken: options.getAdminToken } : {}),
    ...(options?.getEditorGrant ? { getEditorGrant: options.getEditorGrant } : {}),
    ...(options?.getAdminGrant ? { getAdminGrant: options.getAdminGrant } : {}),
    ...(options?.withExclusiveWorkerMutationLock
      ? { withExclusiveWorkerMutationLock: options.withExclusiveWorkerMutationLock }
      : {}),
    getAuthority: options?.getAuthority ?? (async () => currentAuthority),
    ...(options?.resolveApprovedAuthority ? { resolveApprovedAuthority: options.resolveApprovedAuthority } : {}),
    getGrantedScopes:
      options?.getGrantedScopes ??
      (async () => [
        "workers-scripts.metadata_read",
        "workers-scripts.edit",
        "workers-scripts.admin",
      ]),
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
          record.action.kind === "uploadVersionAwaitDecision" ||
          record.action.kind === "createVersionConfig" ||
          record.action.kind === "createVersionAwaitDecision"
        ) {
          releaseUploadModules(record.action.payload, host);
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

  it("keeps agent-facing worker-script-types.d.ts free of approval, simulation, and loose types and partitions session tiers cleanly", () => {
    expect(WORKER_SCRIPT_TYPES_CODE).not.toMatch(
      /\b(approval|approve|approver|manual review|human review|simulation|provisional)\b/i,
    );
    expect(WORKER_SCRIPT_TYPES_CODE).not.toMatch(/:\s*(any|unknown|never)\b/);
    expect(WORKER_SCRIPT_TYPES_CODE).toMatch(/export interface CloudflareWorkerScriptSession\b/);
    expect(WORKER_SCRIPT_TYPES_CODE).toMatch(
      /export interface CloudflareWorkerScriptEditorSession extends CloudflareWorkerScriptSession\b/,
    );
    expect(WORKER_SCRIPT_TYPES_CODE).toMatch(
      /export interface CloudflareWorkerScriptAdminSession extends CloudflareWorkerScriptEditorSession\b/,
    );
    // deleteScript must only appear on the Admin interface, not on ReadOnly or Editor
    const beforeAdmin = WORKER_SCRIPT_TYPES_CODE.split("export interface CloudflareWorkerScriptAdminSession")[0]!;
    expect(beforeAdmin).not.toMatch(/\bdeleteScript\s*\(/);
    const readOnlyBody = WORKER_SCRIPT_TYPES_CODE
      .split("export interface CloudflareWorkerScriptSession")[1]!
      .split("export interface CloudflareWorkerScriptEditorSession")[0]!;
    expect(readOnlyBody).not.toMatch(/\b(uploadVersion|deployVersion|rollbackDeployment|setSubdomain|deleteScript|deleteSecret)\s*\(/);
    expect(beforeAdmin).not.toMatch(/^ +deleteSecret\(/m);
    expect(WORKER_SCRIPT_TYPES_CODE).toContain("?access=read");
    expect(WORKER_SCRIPT_TYPES_CODE).toContain("?access=edit");
    expect(WORKER_SCRIPT_TYPES_CODE).toContain("?access=admin");
    expect(WORKER_SCRIPT_TYPES_CODE).toContain("`/settings`");
    expect(WORKER_SCRIPT_TYPES_CODE).toContain("when `/settings` returns 404");
    expect(WORKER_SCRIPT_TYPES_CODE).toContain("listDeployments()");
    for (const iface of ["SetWorkerSubdomainResult", "WorkerDeploymentResult", "WorkerRollbackResult"]) {
      const body = WORKER_SCRIPT_TYPES_CODE.split(`export interface ${iface}`)[1]?.split("}")[0] ?? "";
      expect(body).toContain('status: "submitted"');
    }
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

    let driftErr = "";
    try {
      await h.applyWithCleanup(id);
    } catch (err) {
      driftErr = err instanceof Error ? err.message : String(err);
    }
    expect(driftErr).toMatch(/latest version changed after approval/i);
    expect(driftErr).not.toContain(V1_UUID);
    expect(driftErr).not.toContain(V2_UUID);
    expect(h.journal.get(id)?.state).toBe("failed");
    // Active deployment drift must also omit provider deployment IDs (Pass 28 Finding 1)
    const hDep = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versionDetails: { [V2_UUID]: { id: V2_UUID, number: 2 } },
      deployments: [{ id: "dep-live-secret-999", versions: [{ version_id: V2_UUID, percentage: 100 }] }],
    });
    const depId = await hDep.bound.submit(
      hDep.queue,
      "deployVersion",
      {
        versions: [{ versionId: V2_UUID, percentage: 100 }],
        baseline: { activeDeploymentId: "dep-expected-111" },
      },
      FENCE,
    );
    let depDriftErr = "";
    try {
      await hDep.applyWithCleanup(depId);
    } catch (err) {
      depDriftErr = err instanceof Error ? err.message : String(err);
    }
    expect(depDriftErr).toMatch(/active deployment changed after approval/i);
    expect(depDriftErr).not.toContain("dep-live-secret-999");
    expect(depDriftErr).not.toContain("dep-expected-111");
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
    expect(modernBody).not.toHaveProperty("usage_model");
    expect(JSON.stringify(h.submitted.find((s) => s.id === id)?.description ?? {})).not.toContain("Usage model");

    modernBody = undefined;
    const uploadExplicitUsage = await captureUploadPayload(h.files);
    const idExplicitUsage = await h.bound.submit(
      h.queue,
      "uploadVersionConfig",
      {
        ...uploadExplicitUsage,
        compatibilityDate: DEFAULT_WORKER_COMPATIBILITY_DATE,
        usageModel: "unbound",
        isZeroVersion: true,
        autoApproved: false,
        baseline: { latestVersionId: null },
      },
      FENCE,
    );
    await h.applyWithCleanup(idExplicitUsage);
    expect(modernBody?.["usage_model"]).toBe("unbound");
    expect(JSON.stringify(h.submitted.find((s) => s.id === idExplicitUsage)?.description ?? {})).toContain("unbound");
  });

  it("does not fall back to modern JSON POST on 0-version Worker 404 with permission refusal (10023) or rate limit (971) (Pass 46 Finding 1)", async () => {
    for (const [code, message, expectedErr] of [
      [10023, "You do not have permission to upload versions", /Workers Scripts Write \(workers-scripts\.edit\)/],
      [971, "Rate limit exceeded", /rate limit|971|retry|404/i],
    ] as const) {
      const h = createHarness({ workerId: WORKER_ID });
      let legacyPostCalls = 0, modernPostCalls = 0;
      stubSingleWorker({
        workerId: WORKER_ID,
        subdomain: { enabled: false, previews_enabled: false },
        versions: [],
        onPostVersions: async (ctx, isModern) => {
          if (isModern) {
            modernPostCalls += 1;
            return cfOk({ id: V1_UUID, number: 1 });
          }
          legacyPostCalls += 1;
          return cfErr(404, message, code);
        },
      });
      const upload = await captureUploadPayload(h.files);
      const id = await h.bound.submit(
        h.queue,
        "uploadVersionConfig",
        { ...upload, compatibilityDate: DEFAULT_WORKER_COMPATIBILITY_DATE, isZeroVersion: true, autoApproved: false, baseline: { latestVersionId: null } },
        FENCE,
      );
      await expect(h.applyWithCleanup(id)).rejects.toThrow(expectedErr);
      expect(legacyPostCalls).toBe(1);
      expect(modernPostCalls).toBe(0);
    }
  });

  it("refreshes OAuth token once on 401 and surfaces ActionOutcomeUnknownError on 500 after dispatch", async () => {
    let tokenCalls = 0;
    let currentToken = "stale-token";
    const h = createHarness({
      getToken: async (opts) => {
        tokenCalls++;
        if (opts?.forceRefresh) currentToken = "fresh-token";
        return currentToken;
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
    expect(tokenCalls).toBe(6);
    expect(authHeaderSeen).toBe("Bearer fresh-token");
    expect(h.journal.get(id)?.state).toBe("failed");
  });

  it("executes deployVersion and rollbackDeployment with percentage split payloads", async () => {
    const h = createHarness({ workerId: WORKER_ID });
    const deployedBodies: unknown[] = [];
    stubSingleWorker({
      workerId: WORKER_ID,
      deployments: [{ id: "dep-0", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
      versions: [
        { id: V1_UUID, number: 1 },
        { id: V2_UUID, number: 2 },
      ],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1 },
        [V2_UUID]: { id: V2_UUID, number: 2 },
      },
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

  it("validates setSubdomain approval card and turns confirmed 404 on 0-version Worker into ActionApplyError while keeping transient 404 retryable", async () => {
    const h = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [],
      subdomain: { enabled: false, previews_enabled: false },
      onPostSubdomain: () => cfNotFound("script not found"),
    });

    const id = await h.bound.submit(
      h.queue,
      "setSubdomain",
      {
        ...normalizeSetSubdomainInput({ enabled: true, previewsEnabled: true }, SCRIPT_NAME),
        effectivePreviewsEnabled: true,
        baseline: { latestVersionStatus: "empty", subdomainEnabled: false, previewsEnabled: false },
      },
      FENCE,
    );
    expect(h.submitted[0]?.description.description).toMatch(/Version URLs/i);
    await expect(h.applyWithCleanup(id)).rejects.toThrow(/has no uploaded script version yet/i);

    // Pass 19 Finding 1: transient routing 404 (7003) on a Worker with an existing version must stay retryable (not ActionApplyError)
    const h2 = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      subdomain: { enabled: false, previews_enabled: false },
      onPostSubdomain: () => cfErr(404, "Could not route to script", 7003),
    });
    const id2 = await h2.bound.submit(
      h2.queue,
      "setSubdomain",
      {
        ...normalizeSetSubdomainInput({ enabled: true, previewsEnabled: false }, SCRIPT_NAME),
        effectivePreviewsEnabled: false,
        baseline: { latestVersionStatus: "version", latestVersionId: V1_UUID, subdomainEnabled: false, previewsEnabled: false },
      },
      FENCE,
    );
    let transientErr: unknown;
    try {
      await h2.applyWithCleanup(id2);
    } catch (err) {
      transientErr = err;
    }
    expect(transientErr).toBeDefined();
    expect(transientErr).not.toBeInstanceOf(ActionApplyError);
    expect(transientErr instanceof Error ? transientErr.message : String(transientErr)).not.toMatch(/no uploaded script version yet/i);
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
    const deleteDesc = h.submitted.at(-1)?.description.description ?? "";
    expect(deleteDesc).toMatch(/all of its versions and deployments/i);
    expect(deleteDesc).toMatch(/Durable Object namespaces it owns and their stored data/i);
    expect(deleteDesc).toMatch(/no version history to roll back to/i);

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
    expect(() => validateTargetVersionId("latest")).toThrow(/full version UUID/i);
    expect(validateTargetVersionId(V1_UUID.toUpperCase())).toBe(V1_UUID);

    expect(() =>
      validateWorkerBindingInputs([{ name: "API_KEY", type: "secret_text" } as never]),
    ).toThrow(/secret_text/i);
    // Cross-resource bindings require an explicit destination grant and are rejected in uploadVersion
    for (const crossBinding of [
      { name: "KV", type: "kv_namespace", namespace_id: "ns-1" },
      { name: "DB", type: "d1", id: "d1-uuid" },
      { name: "BUCKET", type: "r2_bucket", bucket_name: "prod-data" },
      { name: "API", type: "service", service: "auth-svc" },
      { name: "DO_NS", type: "durable_object_namespace", class_name: "Counter" },
      { name: "Q", type: "queue", queue_name: "jobs" },
      { name: "SEC", type: "secrets_store_secret", store_id: "s1", secret_name: "db" },
      { name: "AI", type: "ai" },
      { name: "BR", type: "browser" },
      { name: "RL", type: "ratelimit", namespace_id: "1", simple: { limit: 10, period: 60 } },
    ]) {
      expect(() => validateWorkerBindingInputs([crossBinding as never])).toThrow(
        /cross-resource binding type.*explicit destination grant/i,
      );
    }
    expect(
      serializeWorkerBindingsForCloudflare([
        { name: "CFG", type: "plain_text", text: "v" },
        { name: "META", type: "version_metadata" },
        { name: "ASSETS", type: "assets" },
        { name: "JSON_CFG", type: "json", json: { enabled: true } },
      ]),
    ).toEqual([
      { name: "CFG", type: "plain_text", text: "v" },
      { name: "META", type: "version_metadata" },
      { name: "ASSETS", type: "assets" },
      { name: "JSON_CFG", type: "json", json: { enabled: true } },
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
    expect(() =>
      normalizeSetSubdomainInput({ enabled: true, previewsEnabled: false }, "reports_internal"),
    ).toThrow(/cannot serve on workers\.dev/i);
    expect(() =>
      normalizeSetSubdomainInput({ enabled: true, previewsEnabled: false }, "a".repeat(64)),
    ).toThrow(/cannot serve on workers\.dev/i);
    expect(() =>
      normalizeSetSubdomainInput({ enabled: true, previewsEnabled: false }, "-bad-name"),
    ).toThrow(/cannot serve on workers\.dev/i);
    expect(() =>
      normalizeSetSubdomainInput({ enabled: false, previewsEnabled: true }, "reports_internal"),
    ).toThrow(/cannot serve on workers\.dev/i);
    expect(
      normalizeSetSubdomainInput({ enabled: true, previewsEnabled: false }, "a".repeat(63)),
    ).toEqual({ enabled: true, previewsEnabled: false });
    expect(
      normalizeSetSubdomainInput({ enabled: false, previewsEnabled: false }, "reports_internal"),
    ).toEqual({ enabled: false, previewsEnabled: false });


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

    // Pass 19 Finding 2: clearing a named non-nullable limit (cpu_ms: null) omits cpu_ms while preserving sibling subrequests
    const clearedCpuMs = projectUploadRuntimeSettings(
      { limits: { cpu_ms: 50, subrequests: 100 } },
      validateUploadVersionInput({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default {};" }],
        settings: { limits: { cpu_ms: null } },
      }),
    );
    expect(clearedCpuMs.runtimeChangedKeys).toEqual(["limits"]);
    expect(clearedCpuMs.clearedRuntimeKeys).toEqual(["limits"]);
    expect(clearedCpuMs.outgoingSettings["limits"]).toEqual({ subrequests: 100 });

    // Pass 54 Finding 2: explicit empty object `{}` on optional named-property object without minProperties is preserved
    const explicitEmptyLive = projectUploadRuntimeSettings(
      { limits: {} },
      validateUploadVersionInput({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default {};" }],
      }),
    );
    expect(explicitEmptyLive.outgoingSettings["limits"]).toEqual({});
    expect(explicitEmptyLive.runtimeChangedKeys).toEqual([]);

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
        settings: { limits: { cpu_ms: 50 } },
        outgoingSettings: {},
        autoApproved: false,
        baseline: { latestVersionId: V1_UUID },
      },
      FENCE,
    );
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
    expect(formatBindingSummaryForApproval({ name: "EMPTY_VAR", type: "plain_text", text: "" })).toBe(
      "EMPTY_VAR (plain_text: 0 chars)",
    );
    expect(formatBindingSummaryForApproval({ name: "CFG", type: "json", json: { a: 1 } })).toBe(
      "CFG (json)",
    );
    expect(formatBindingSummaryForApproval({ name: "META", type: "version_metadata" })).toBe(
      "META (version_metadata)",
    );
    expect(formatBindingSummaryForApproval({ name: "ASSETS", type: "assets" })).toBe(
      "ASSETS (assets)",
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
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1 },
        [V2_UUID]: { id: V2_UUID, number: 2 },
      },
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
    // #1451.3 & Pass 57 Finding 3: full UUIDs and matching upload-handle labels appear on both upload and deploy cards
    const upCardJson = JSON.stringify(h.submitted.find((s) => s.id === upId)?.description);
    expect(upCardJson).toContain("Upload handle");
    expect(upCardJson).toContain(provId);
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
  });

  it("validates settings.placement union variants and replaces placement as a unit", () => {
    const baseInput = {
      mainModule: "index.js",
      modules: [{ filename: "index.js", content: "export default {};" }],
    };

    // Valid placement variants
    const validPlacements: readonly WorkerJsonValue[] = [
      null,
      { mode: "smart" },
      { region: "aws:us-east-1" },
      { hostname: "api.example.com" },
      { host: "api.example.com:443" },
      { mode: "targeted", region: "aws:us-east-1" },
      { mode: "targeted", target: [{ region: "aws:us-east-1" }] },
    ];
    for (const placement of validPlacements) {
      const validated = validateUploadVersionInput(
        { ...baseInput, settings: { placement } },
        SCRIPT_NAME,
      );
      expect(validated.settings?.["placement"]).toEqual(placement);
    }

    // Invalid placement combinations must be rejected
    const invalidPlacements: unknown[] = [
      {},
      { mode: "smart", region: "aws:us-east-1" },
      { mode: "smart", target: [{ region: "aws:us-east-1" }] },
      { region: "aws:us-east-1", hostname: "api.example.com" },
      { mode: "targeted" },
      { mode: "targeted", region: "aws:us-east-1", target: [{ hostname: "api.example.com" }] },
      { mode: "targeted", target: [] },
      { mode: "targeted", target: [{ region: "aws:us-east-1" }, { hostname: "api.example.com" }] },
      { mode: "targeted", target: [{ region: "aws:us-east-1", host: "api.example.com:443" }] },
      { target: [{ region: "aws:us-east-1" }] },
      { mode: "invalid" },
      { unknownKey: "x" },
    ];
    for (const placement of invalidPlacements) {
      expect(() =>
        validateUploadVersionInput({ ...baseInput, settings: { placement: placement as never } }, SCRIPT_NAME),
      ).toThrow(/settings\.placement/);
    }

    // Replacing live { mode: "smart" } with { region: "aws:us-east-1" } replaces placement as a unit
    const switchToRegion = validateUploadVersionInput(
      { ...baseInput, settings: { placement: { region: "aws:us-east-1" } } },
      SCRIPT_NAME,
    );
    const projected = projectUploadRuntimeSettings(
      { placement: { mode: "smart" } },
      switchToRegion,
    );
    expect(projected.outgoingSettings["placement"]).toEqual({ region: "aws:us-east-1" });
    expect(projected.runtimeChangedKeys).toContain("placement");
  });

  it("carries live containers across uploads and fails closed on malformed container configs", async () => {
    expect(extractLiveContainers({ containers: [{ class_name: "Sandbox" }] })).toEqual([
      { class_name: "Sandbox" },
    ]);
    expect(extractLiveContainers({ containers: [] })).toBeUndefined();
    expect(() => extractLiveContainers({ containers: "bad" })).toThrow(/unsupported containers/);
    expect(() => extractLiveContainers({ containers: [{}] })).toThrow(/missing a valid class_name/);

    let uploadedMultipartMeta: Record<string, unknown> | undefined;
    const h = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        uploadedMultipartMeta = parsed.metadata;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const up = await captureUploadPayload(h.files);
    const id = await h.bound.submit(
      h.queue,
      "uploadVersion",
      {
        ...up,
        carriedContainers: [{ class_name: "Sandbox" }],
        carriedExports: { api: { type: "worker", cache: { enabled: false } } },
        baseline: { latestVersionId: V1_UUID },
      },
      FENCE,
    );
    const cardWithCarriedJson = JSON.stringify(h.submitted.at(-1)!.description);
    expect(cardWithCarriedJson).toContain("Preserves any existing container and Worker entrypoint export configuration");
    expect(cardWithCarriedJson).not.toContain("Sandbox");
    // Pass 60 Finding 2: card description must not reveal whether containers or exports exist on the pinned version
    const upPlain = await captureUploadPayload(h.files);
    await h.bound.submit(h.queue, "uploadVersion", { ...upPlain, baseline: { latestVersionId: V1_UUID } }, FENCE);
    const cardWithoutCarriedJson = JSON.stringify(h.submitted.at(-1)!.description);
    expect(cardWithCarriedJson).toBe(cardWithoutCarriedJson);
    await h.applyWithCleanup(id);
    expect(uploadedMultipartMeta?.["containers"]).toEqual([{ class_name: "Sandbox" }]);
    expect(uploadedMultipartMeta?.["exports"]).toEqual({
      api: { type: "worker", cache: { enabled: false } },
    });
  });

  it("marks uploadVersion terminal unknown-outcome and refuses retry when versionIds.bind fails after POST succeeds (Pass 26 Finding 1)", async () => {
    const h = createHarness({ workerId: WORKER_ID });
    let postCount = 0;
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      onPostVersions: async () => {
        postCount++;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const provisionalVersionId = allocateProvisionalVersionId(h.host.versionIds!);
    const origBind = h.host.versionIds!.bind.bind(h.host.versionIds!);
    h.host.versionIds!.bind = () => {
      throw new Error("simulated post-POST handle persistence failure");
    };
    const up = await captureUploadPayload(h.files);
    const id = await h.bound.submit(
      h.queue,
      "uploadVersion",
      { ...up, provisionalVersionId, baseline: { latestVersionId: V1_UUID } },
      FENCE,
    );
    await expect(h.applyWithCleanup(id)).rejects.toThrow(/recording the version handle failed/);
    expect(postCount).toBe(1);
    expect(h.journal.get(id)?.state).toBe("failed");
    // Restoring bind and retrying the same action must NOT send a second POST
    h.host.versionIds!.bind = origBind;
    await expect(h.applyWithCleanup(id)).rejects.toThrow(/recording the version handle failed/);
    expect(postCount).toBe(1);
  });

  it("extracts supported live worker entrypoint exports and fails closed on durable-object or malformed exports (Pass 24 Finding 1)", () => {
    expect(
      extractLiveWorkerExports({
        exports: {
          api: { type: "worker", cache: { enabled: false } },
          workerWithState: { type: "worker", state: "created" },
        },
      }),
    ).toEqual({
      api: { type: "worker", cache: { enabled: false } },
      workerWithState: { type: "worker", state: "created" },
    });
    expect(extractLiveWorkerExports({ exports: {} })).toBeUndefined();
    expect(() =>
      extractLiveWorkerExports({ exports: { Counter: { type: "durable-object", storage: "sqlite" } } }),
    ).toThrow(/cannot be preserved safely/);
    expect(() =>
      extractLiveWorkerExports({ exports: { api: { type: "worker", cache: { enabled: "yes" } } } }),
    ).toThrow(/cannot be preserved safely/);
    expect(() => extractLiveWorkerExports({ exports: "bad" })).toThrow(/unsupported exports/);
  });

  it("refuses uploadVersion apply when version baseline is unknown or becomes unverifiable", async () => {
    const h = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
    });
    const up = await captureUploadPayload(h.files);
    const idUnknown = await h.bound.submit(
      h.queue,
      "uploadVersion",
      { ...up, baseline: { latestVersionId: null, latestVersionStatus: "unknown" } },
      FENCE,
    );
    await expect(h.applyWithCleanup(idUnknown)).rejects.toThrow(/verified latest version ID/i);

    const hLiveUnknown = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      onGetVersions: (ctx, isModern) => {
        if (isModern) return cfNotFound();
        const page = ctx.url.searchParams.get("page") ?? "1";
        if (page !== "1") return cfOk({ items: [] });
        return ctx.url.searchParams.get("per_page") === "1"
          ? cfOk({ items: [{ number: 1, created_on: "2026-01-15T00:00:00Z" }] })
          : cfOk({ items: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }] });
      },
    });
    const up2 = await captureUploadPayload(hLiveUnknown.files);
    const idDrift = await hLiveUnknown.bound.submit(
      hLiveUnknown.queue,
      "uploadVersion",
      { ...up2, baseline: { latestVersionId: V1_UUID, latestVersionStatus: "version" } },
      FENCE,
    );
    await expect(hLiveUnknown.applyWithCleanup(idDrift)).rejects.toThrow(/latest version could not be verified/i);
  });

  it("warns approvers generically without leaking unmodeled live setting names (Pass 5 Finding 1 / Pass 14 Finding 2)", async () => {
    const h = createHarness({ workerId: WORKER_ID });
    const up = await captureUploadPayload(h.files);
    await h.bound.submit(
      h.queue,
      "uploadVersionConfig",
      { ...up, unmodeledDroppedKeys: ["package_dependencies", "unknown_future_field"] },
      FENCE,
    );
    const cardJson = JSON.stringify(h.submitted.at(-1)!.description);
    expect(cardJson).toContain("Omitted live settings");
    expect(cardJson).toContain("Some existing Worker settings cannot be carried forward by version upload and will be omitted");
    expect(cardJson).not.toContain("package_dependencies");
    expect(cardJson).not.toContain("unknown_future_field");
    expect(cardJson).toContain("will omit existing live Worker configuration");
  });

  it("validates settings.limits and settings.cache_options shapes while allowing null clears (Pass 5 Finding 3)", () => {
    const base = { mainModule: "index.js", modules: [{ filename: "index.js", content: "export default {};" }] };
    // Valid limits & cache_options (including explicit null clears)
    expect(validateUploadVersionInput({ ...base, settings: { limits: { cpu_ms: 50, subrequests: 100 } } }).settings?.["limits"]).toEqual({ cpu_ms: 50, subrequests: 100 });
    expect(validateUploadVersionInput({ ...base, settings: { limits: { cpu_ms: null } } }).settings?.["limits"]).toEqual({ cpu_ms: null });
    expect(validateUploadVersionInput({ ...base, settings: { limits: null } }).settings?.["limits"]).toBeNull();
    expect(validateUploadVersionInput({ ...base, settings: { cache_options: { enabled: true, cross_version_cache: false } } }).settings?.["cache_options"]).toEqual({ enabled: true, cross_version_cache: false });
    expect(validateUploadVersionInput({ ...base, settings: { cache_options: { enabled: null } } }).settings?.["cache_options"]).toEqual({ enabled: null });
    expect(validateUploadVersionInput({ ...base, settings: { cache_options: null } }).settings?.["cache_options"]).toBeNull();

    // Malformed limits
    expect(() => validateUploadVersionInput({ ...base, settings: { limits: {} } })).toThrow(/settings\.limits cannot be empty/);
    expect(() => validateUploadVersionInput({ ...base, settings: { limits: "fast" } })).toThrow(/settings\.limits must be a plain object or null/);
    expect(() => validateUploadVersionInput({ ...base, settings: { limits: { cpu_ms: "50" } } })).toThrow(/settings\.limits\.cpu_ms must be a positive integer or null/);
    expect(() => validateUploadVersionInput({ ...base, settings: { limits: { cpu_ms: 0 } } })).toThrow(/settings\.limits\.cpu_ms must be a positive integer or null/);
    expect(() => validateUploadVersionInput({ ...base, settings: { limits: { subrequests: 1.5 } } })).toThrow(/settings\.limits\.subrequests must be a positive integer or null/);
    expect(() => validateUploadVersionInput({ ...base, settings: { limits: { bogus: 10 } } })).toThrow(/settings\.limits does not allow subkey "bogus"/);

    // Malformed cache_options
    expect(() => validateUploadVersionInput({ ...base, settings: { cache_options: {} } })).toThrow(/settings\.cache_options cannot be empty/);
    expect(() => validateUploadVersionInput({ ...base, settings: { cache_options: true } })).toThrow(/settings\.cache_options must be a plain object or null/);
    expect(() => validateUploadVersionInput({ ...base, settings: { cache_options: { enabled: "yes" } } })).toThrow(/settings\.cache_options\.enabled must be a boolean or null/);
    expect(() => validateUploadVersionInput({ ...base, settings: { cache_options: { bogus: true } } })).toThrow(/settings\.cache_options does not allow subkey "bogus"/);
  });

  it("treats pinned modern version as authoritative without resurrecting cleared legacy /settings fields (Pass 51 Finding 1)", () => {
    // Latest modern version cleared subrequests, placement, cache_options, containers, exports, and compatibility_flags
    // relative to deployed legacy /settings -> none of the stale /settings fields are restored.
    const latestCleared = mergeLiveRuntimeSource(
      {
        compatibility_date: "2026-01-15",
        compatibility_flags: ["nodejs_compat"],
        limits: { cpu_ms: 50, subrequests: 100 },
        placement: { mode: "smart" },
        cache_options: { enabled: true },
        containers: [{ class_name: "LegacyContainer" }],
        exports: { default: { type: "worker" } },
      },
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 25 } },
    );
    // Pass 98 / Pass 101 Finding 1: when /settings is not verified against the pinned version, never resurrect
    // stale fields into merged, and flag omitted auto-carry runtime keys (including exports) so uploadVersion fails closed.
    expect(latestCleared.unreconciledKeys).toEqual(["cache_options.enabled", "exports", "limits.subrequests", "placement"]);
    expect(latestCleared.merged).toEqual({
      compatibility_date: "2026-01-15",
      compatibility_flags: [],
      limits: { cpu_ms: 25 },
    });

    // Pass 98 / Pass 101 Finding 1: when /settings IS verified against the 100%-deployed pinned version, carry
    // omitted placement, cache_options, usage_model, exports, and agreeing limits subkeys (never containers/flags).
    const verifiedCarry = mergeLiveRuntimeSource(
      {
        compatibility_date: "2026-01-15",
        compatibility_flags: ["nodejs_compat"],
        usage_model: "standard",
        limits: { cpu_ms: 50, subrequests: 100 },
        placement: { mode: "smart" },
        cache_options: { enabled: true },
        containers: [{ class_name: "LegacyContainer" }],
        exports: { default: { type: "worker", cache: { enabled: true } } },
      },
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 50 } },
      { settingsMatchesLatest: true },
    );
    expect(verifiedCarry.unreconciledKeys).toEqual([]);
    expect(verifiedCarry.merged).toEqual({
      compatibility_date: "2026-01-15",
      compatibility_flags: [],
      usage_model: "standard",
      limits: { cpu_ms: 50, subrequests: 100 },
      placement: { mode: "smart" },
      cache_options: { enabled: true },
      exports: { default: { type: "worker", cache: { enabled: true } } },
    });

    // Pass 101 Finding 1: verified /settings exports disagreement or malformed exports fail closed; unverified disagreement flags exportsConflict without corrupting modern exports.
    const unverifiedExportsConflict = mergeLiveRuntimeSource(
      { compatibility_date: "2026-01-15", exports: { api: { type: "worker", cache: { enabled: true } } } },
      { compatibility_date: "2026-01-15", exports: { api: { type: "worker", cache: { enabled: false } } } },
    );
    expect(unverifiedExportsConflict.exportsConflict).toBe(true);
    expect(unverifiedExportsConflict.merged?.["exports"]).toEqual({ api: { type: "worker", cache: { enabled: false } } });
    expect(() =>
      mergeLiveRuntimeSource(
        { compatibility_date: "2026-01-15", exports: { api: { type: "worker", cache: { enabled: true } } } },
        { compatibility_date: "2026-01-15", exports: { api: { type: "worker", cache: { enabled: false } } } },
        { settingsMatchesLatest: true },
      ),
    ).toThrow(/version and \/settings responses disagree on runtime exports/);
    expect(() =>
      mergeLiveRuntimeSource(
        { compatibility_date: "2026-01-15", exports: "bad" },
        { compatibility_date: "2026-01-15" },
        { settingsMatchesLatest: true },
      ),
    ).toThrow(/unsupported exports configuration/);

    // When limits subkeys disagree even with settingsMatchesLatest: true, do not mix subkeys from /settings.
    const disagreeingLimits = mergeLiveRuntimeSource(
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 50, subrequests: 100 } },
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 25 } },
      { settingsMatchesLatest: true },
    );
    expect(disagreeingLimits.unreconciledKeys).toEqual(["limits.subrequests"]);
    expect(disagreeingLimits.merged).toEqual({
      compatibility_date: "2026-01-15",
      compatibility_flags: [],
      limits: { cpu_ms: 25 },
    });

    // Empty object / null-only /settings fields do not create false unreconciled keys; unmodeled subkeys/shapes are preserved for escalation or flagged.
    const emptySettingsObj = mergeLiveRuntimeSource(
      { compatibility_date: "2026-01-15", placement: {}, limits: { cpu_ms: null } },
      { compatibility_date: "2026-01-15" },
    );
    expect(emptySettingsObj.unreconciledKeys).toEqual([]);
    const unmodeledVerified = mergeLiveRuntimeSource(
      { compatibility_date: "2026-01-15", placement: { future_mode: true }, limits: { cpu_ms: 50, future_limit: 9 } },
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 50 } },
      { settingsMatchesLatest: true },
    );
    expect(unmodeledVerified.unreconciledKeys).toEqual([]);
    expect(unmodeledVerified.merged).toEqual({
      compatibility_date: "2026-01-15",
      compatibility_flags: [],
      placement: { future_mode: true },
      limits: { cpu_ms: 50, future_limit: 9 },
    });
    const unmodeledUnverified = mergeLiveRuntimeSource(
      { compatibility_date: "2026-01-15", placement: { future_mode: true }, limits: { cpu_ms: 50, future_limit: 9 } },
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 50 } },
    );
    expect(unmodeledUnverified.unreconciledKeys).toEqual(["limits.future_limit", "placement"]);

    // Pass 91 Finding 1: when a modern version omits compatibility_date while /settings has one,
    // fail closed unless /settings was verified against the same version.
    const omittedDateUnverified = mergeLiveRuntimeSource(
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 50 } },
      { limits: { cpu_ms: 25 } },
    );
    expect(omittedDateUnverified.unreconciledKeys).toEqual(["compatibility_date"]);
    expect(omittedDateUnverified.merged).toEqual({ compatibility_flags: [], limits: { cpu_ms: 25 } });
    const omittedDateVerified = mergeLiveRuntimeSource(
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 50 } },
      { limits: { cpu_ms: 25 } },
      { settingsMatchesLatest: true },
    );
    expect(omittedDateVerified.unreconciledKeys).toEqual([]);
    expect(omittedDateVerified.merged).toEqual({
      compatibility_date: "2026-01-15",
      compatibility_flags: [],
      limits: { cpu_ms: 25 },
    });

    // Pass 92 Finding 1: merge legacy version detail script_runtime (limits.subrequests) into modern version detail without reading unversioned /settings, and refuse disagreement.
    const mergedLegacySubreq = mergeLiveRuntimeSource(
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 999, subrequests: 9999 } },
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 50 } },
      {
        legacyVersionRaw: {
          resources: {
            script_runtime: {
              compatibility_date: "2026-01-15",
              limits: { cpu_ms: 50, subrequests: 1000 },
            },
          },
        },
      },
    );
    expect(mergedLegacySubreq.unreconciledKeys).toEqual([]);
    expect(mergedLegacySubreq.merged).toEqual({
      compatibility_date: "2026-01-15",
      compatibility_flags: [],
      limits: { cpu_ms: 50, subrequests: 1000 },
    });
    expect(() =>
      mergeLiveRuntimeSource(
        null,
        { compatibility_date: "2026-01-15", limits: { cpu_ms: 50 } },
        {
          legacyVersionRaw: {
            resources: { script_runtime: { limits: { cpu_ms: 100, subrequests: 1000 } } },
          },
        },
      ),
    ).toThrow(/disagree on runtime limits\.cpu_ms/i);
    // Pass 96 Finding 1: preserve legacy resources.script_runtime.exports when modern omits exports, and fail closed on disagreement or malformed exports.
    const mergedLegacyExports = mergeLiveRuntimeSource(
      null,
      { compatibility_date: "2026-01-15" },
      { legacyVersionRaw: { resources: { script_runtime: { exports: { api: { type: "worker", cache: { enabled: false } } } } } } },
    );
    expect(mergedLegacyExports.unreconciledKeys).toEqual([]);
    expect(mergedLegacyExports.merged).toEqual({
      compatibility_date: "2026-01-15",
      compatibility_flags: [],
      exports: { api: { type: "worker", cache: { enabled: false } } },
    });
    const matchedExports = mergeLiveRuntimeSource(
      null,
      { compatibility_date: "2026-01-15", exports: { api: { type: "worker", state: "created", cache: { enabled: false } } } },
      { legacyVersionRaw: { resources: { script_runtime: { exports: { api: { type: "worker", cache: { enabled: false } } } } } } },
    );
    expect(matchedExports.unreconciledKeys).toEqual([]);
    expect(() =>
      mergeLiveRuntimeSource(
        null,
        { compatibility_date: "2026-01-15", exports: { api: { type: "worker", cache: { enabled: true } } } },
        { legacyVersionRaw: { resources: { script_runtime: { exports: { api: { type: "worker", cache: { enabled: false } } } } } } },
      ),
    ).toThrow(/disagree on runtime exports/);
    expect(() =>
      mergeLiveRuntimeSource(
        null,
        { compatibility_date: "2026-01-15", exports: { api: { type: "worker" } } },
        { legacyVersionRaw: { resources: { script_runtime: { exports: { other: { type: "worker" } } } } } },
      ),
    ).toThrow(/disagree on runtime exports/);
    expect(() =>
      mergeLiveRuntimeSource(
        null,
        { compatibility_date: "2026-01-15" },
        { legacyVersionRaw: { resources: { script_runtime: { exports: "bad" } } } },
      ),
    ).toThrow(/unsupported exports/);
    // Pass 102 Finding 1: omitted compatibility_flags means [] per OpenAPI spec on both modern and legacy version responses.
    expect(() =>
      mergeLiveRuntimeSource(
        null,
        { compatibility_date: "2026-01-15" },
        { legacyVersionRaw: { resources: { script_runtime: { compatibility_flags: ["nodejs_compat"] } } } },
      ),
    ).toThrow(/disagree on runtime compatibility_flags/i);
    expect(() =>
      mergeLiveRuntimeSource(
        null,
        { compatibility_date: "2026-01-15", compatibility_flags: ["nodejs_compat"] },
        { legacyVersionRaw: { resources: { script_runtime: { compatibility_date: "2026-01-15" } } } },
      ),
    ).toThrow(/disagree on runtime compatibility_flags/i);
    expect(() =>
      mergeLiveRuntimeSource(
        null,
        { compatibility_date: "2026-01-15" },
        { legacyVersionRaw: { resources: { script_runtime: { compatibility_flags: "nodejs_compat" } } } },
      ),
    ).toThrow(/unsupported compatibility_flags/i);
    const matchedEmptyFlags = mergeLiveRuntimeSource(
      null,
      { compatibility_date: "2026-01-15" },
      { legacyVersionRaw: { resources: { script_runtime: { compatibility_flags: [] } } } },
    );
    expect(matchedEmptyFlags.unreconciledKeys).toEqual([]);
    expect(matchedEmptyFlags.merged).toEqual({ compatibility_date: "2026-01-15", compatibility_flags: [] });

    // Pass 103 Finding 1: when modern version is unavailable, unverified /settings must NOT be blindly inherited;
    // legacy version detail is authoritative over /settings and remaining /settings require settingsMatchesLatest.
    const unverifiedLegacyFallback = mergeLiveRuntimeSource(
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 50 } },
      null,
    );
    expect(unverifiedLegacyFallback.unreconciledKeys).toEqual(["compatibility_date", "limits.cpu_ms"]);
    expect(unverifiedLegacyFallback.merged).toEqual({});
    const verifiedLegacyFallback = mergeLiveRuntimeSource(
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 50 }, placement: { mode: "smart" } },
      null,
      {
        settingsMatchesLatest: true,
        legacyVersionRaw: { resources: { script_runtime: { compatibility_date: "2026-01-15", compatibility_flags: [], limits: { cpu_ms: 10 } } } },
      },
    );
    expect(verifiedLegacyFallback.unreconciledKeys).toEqual([]);
    expect(verifiedLegacyFallback.merged).toEqual({
      compatibility_date: "2026-01-15",
      compatibility_flags: [],
      limits: { cpu_ms: 10 },
      placement: { mode: "smart" },
    });
    const unverifiedWithLegacyVer = mergeLiveRuntimeSource(
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 50 }, placement: { mode: "smart" } },
      null,
      {
        settingsMatchesLatest: false,
        legacyVersionRaw: { resources: { script_runtime: { compatibility_date: "2026-01-15", compatibility_flags: [], limits: { cpu_ms: 10 } } } },
      },
    );
    expect(unverifiedWithLegacyVer.unreconciledKeys).toEqual(["placement"]);
    expect(unverifiedWithLegacyVer.merged).toEqual({
      compatibility_date: "2026-01-15",
      compatibility_flags: [],
      limits: { cpu_ms: 10 },
    });
    expect(mergeLiveRuntimeSource(null, null)).toEqual({ merged: null, unreconciledKeys: [] });
    // Per-subkey unreconciled keys for mergeable object settings when modern omits the object
    const omittedObjSubkeys = mergeLiveRuntimeSource(
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 50, subrequests: 100 }, cache_options: { enabled: true, cross_version_cache: true } },
      { compatibility_date: "2026-01-15" },
      { settingsMatchesLatest: false },
    );
    expect(omittedObjSubkeys.unreconciledKeys).toEqual(["cache_options.cross_version_cache", "cache_options.enabled", "limits.cpu_ms", "limits.subrequests"]);
    const omittedObjPartialNull = mergeLiveRuntimeSource(
      { compatibility_date: "2026-01-15", limits: { cpu_ms: 50, subrequests: null } },
      { compatibility_date: "2026-01-15" },
      { settingsMatchesLatest: false },
    );
    expect(omittedObjPartialNull.unreconciledKeys).toEqual(["limits.cpu_ms"]);

    // Pass 8 Finding 1: `/secrets` alone is insufficient when pinned version bindings are unavailable.
    expect(collectLiveSecretNames([], { bindings: [] }, null)).toBeNull();
    expect(collectLiveSecretNames([], { bindings: [] }, { compatibility_date: "2026-01-15" })).toBeNull();
    expect(collectLiveSecretNames([], null, { bindings: [{ name: "UNDEPLOYED_SECRET", type: "secret_text" }] })).toEqual([
      "UNDEPLOYED_SECRET",
    ]);
  });

  it("prefers live token helpers over stale cached getGrantedScopes during guarded writes (Pass 51 Finding 2)", async () => {
    let cachedScopeChecks = 0;
    let adminCalls = 0;
    let currentAdminToken = "initial-admin-tok";
    let deleteAttempts = 0;
    const h = createHarness({
      workerId: WORKER_ID,
      getGrantedScopes: async () => {
        cachedScopeChecks++;
        return ["workers-scripts.metadata_read"]; // stale narrowed cached scopes
      },
      getAdminToken: async (opts) => {
        adminCalls++;
        if (opts?.forceRefresh) currentAdminToken = "fresh-admin-tok";
        return currentAdminToken;
      },
    });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
        onDeleteScript: () => {
          deleteAttempts++;
          if (deleteAttempts === 1) return cfErr(401, "Invalid access token", 10000);
          return cfOk(null);
        },
    });
    const delId = await h.bound.submit(h.queue, "deleteScript", {}, FENCE);
    await h.applyWithCleanup(delId);
    expect(cachedScopeChecks).toBe(0);
    expect(adminCalls).toBe(6);
    expect(deleteAttempts).toBe(2);

    // Binding access ceiling errors from getAdminToken remain terminal ActionApplyError.
    const hCeiling = createHarness({
      workerId: WORKER_ID,
      getGrantedScopes: async () => ["workers-scripts.admin"],
      getAdminToken: async () => {
        throw new ActionApplyError("Binding requires Workers Admin access");
      },
    });
    const delCeilingId = await hCeiling.bound.submit(hCeiling.queue, "deleteScript", {}, FENCE);
    await expect(hCeiling.applyWithCleanup(delCeilingId)).rejects.toBeInstanceOf(ActionApplyError);
  });

  it("explains 0% split version-override exposure on deployVersion approval cards (Pass 6 Finding 4)", async () => {
    const h = createHarness({ workerId: WORKER_ID });
    const v2 = "00000002-0002-4000-8000-000000000002";
    const zeroSplitDesc = WORKER_ACTION_DEFINITIONS.deployVersion.describe(
      { versions: [{ versionId: V1_UUID, percentage: 100 }, { versionId: v2, percentage: 0 }] },
      h.host,
    );
    const zeroCardJson = JSON.stringify(zeroSplitDesc);
    expect(zeroCardJson).toContain("0% split exposure");
    expect(zeroCardJson).toContain("no default traffic");
    expect(zeroCardJson).toContain("version overrides");

    const fullSplitDesc = WORKER_ACTION_DEFINITIONS.deployVersion.describe(
      { versions: [{ versionId: V1_UUID, percentage: 100 }] },
      h.host,
    );
    expect(JSON.stringify(fullSplitDesc)).not.toContain("0% split exposure");
  });

  it("rejects deployVersion and rollbackDeployment fail-closed when target version has Durable Object migrations or details are unavailable (Pass 7 Finding 1)", async () => {
    const h = createHarness({ workerId: WORKER_ID });
    let deployCalled = false;
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [
        { id: V1_UUID, number: 1 },
        { id: V2_UUID, number: 2 },
      ],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1, migrations: { deleted_classes: ["OldDO"], new_tag: "v2" } },
        [V2_UUID]: { id: V2_UUID, number: 2, migrations: { steps: [{ deleted_classes: ["LegacyDO"] }], new_tag: "v3" } },
      },
      onPostDeployments: async () => {
        deployCalled = true;
        return cfOk({ id: "dep-1" });
      },
    });

    // Single-step Durable Object migration rejected at apply time
    const depSingle = await h.bound.submit(
      h.queue,
      "deployVersion",
      { versions: [{ versionId: V1_UUID, percentage: 100 }], baseline: {} },
      FENCE,
    );
    await expect(h.applyWithCleanup(depSingle)).rejects.toThrow(/carries Durable Object migrations/);

    // Multi-step Durable Object migration rejected on rollbackDeployment
    const rbMulti = await h.bound.submit(
      h.queue,
      "rollbackDeployment",
      { versionId: V2_UUID, baseline: {} },
      FENCE,
    );
    await expect(h.applyWithCleanup(rbMulti)).rejects.toThrow(/carries Durable Object migrations/);
    expect(deployCalled).toBe(false);

    // Declarative Durable Object exports and exports_reconciliation are also blocked (Pass 75 Finding 1)
    const hDoExports = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [
        { id: V1_UUID, number: 1 },
        { id: V2_UUID, number: 2 },
      ],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          exports: { Counter: { type: "durable-object", storage: "sqlite" } },
        },
        [V2_UUID]: {
          id: V2_UUID,
          number: 2,
          exports: { api: { type: "worker", cache: { enabled: true } } },
          exports_reconciliation: { deleted: ["OldCounter"] },
        },
      },
      onPostDeployments: async () => {
        deployCalled = true;
        return cfOk({ id: "33333333-3333-4333-8333-333333333301" });
      },
    });
    const depDoExport = await hDoExports.bound.submit(
      hDoExports.queue,
      "deployVersion",
      { versions: [{ versionId: V1_UUID, percentage: 100 }], baseline: {} },
      FENCE,
    );
    await expect(hDoExports.applyWithCleanup(depDoExport)).rejects.toThrow(/carries Durable Object migrations or exports/);
    const rbDoReconcile = await hDoExports.bound.submit(
      hDoExports.queue,
      "rollbackDeployment",
      { versionId: V2_UUID, baseline: {} },
      FENCE,
    );
    await expect(hDoExports.applyWithCleanup(rbDoReconcile)).rejects.toThrow(/carries Durable Object migrations or exports/);
    expect(deployCalled).toBe(false);

    // Plain worker entrypoint exports + empty reconciliation still deploy cleanly
    const hWorkerExports = createHarness({ workerId: WORKER_ID });
    let plainDeployCalled = false;
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          exports: { api: { type: "worker", cache: { enabled: true } } },
          exports_reconciliation: { created: [], deleted: [], renamed: [], updated: [], warnings: [], info: [] },
        },
      },
      onPostDeployments: async () => {
        plainDeployCalled = true;
        return cfOk({ id: "33333333-3333-4333-8333-333333333302" });
      },
    });
    const depPlain = await hWorkerExports.bound.submit(
      hWorkerExports.queue,
      "deployVersion",
      { versions: [{ versionId: V1_UUID, percentage: 100 }], baseline: {} },
      FENCE,
    );
    await hWorkerExports.applyWithCleanup(depPlain);
    expect(plainDeployCalled).toBe(true);

    // Fail-closed when target version details are unavailable (404)
    const hMissing = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      versionDetails: {},
      onPostDeployments: async () => cfOk({ id: "dep-2" }),
    });
    const depMissing = await hMissing.bound.submit(
      hMissing.queue,
      "deployVersion",
      { versions: [{ versionId: V1_UUID, percentage: 100 }], baseline: {} },
      FENCE,
    );
    await expect(hMissing.applyWithCleanup(depMissing)).rejects.toThrow(/version details unavailable/);

    // Chained provisional upload checks resolved version UUID for migrations on apply
    const hChain = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1 },
        [V2_UUID]: { id: V2_UUID, number: 2, migrations: { deleted_classes: ["ChainedDO"] } },
      },
      onPostVersions: async () => cfOk({ id: V2_UUID, number: 2 }),
      onPostDeployments: async () => cfOk({ id: "dep-3" }),
    });
    const provId = allocateProvisionalVersionId(hChain.host.versionIds!);
    const upload = await captureUploadPayload(hChain.files);
    const upId = await hChain.bound.submit(
      hChain.queue,
      "uploadVersion",
      { ...upload, provisionalVersionId: provId, autoApproved: false, baseline: { latestVersionId: V1_UUID } },
      FENCE,
    );
    const chainedDep = await hChain.bound.submit(
      hChain.queue,
      "deployVersion",
      { versions: [{ versionId: provId, percentage: 100 }], baseline: {} },
      FENCE,
    );
    await hChain.applyWithCleanup(upId);
    await expect(hChain.applyWithCleanup(chainedDep)).rejects.toThrow(/carries Durable Object migrations/);

    // Pass 9 Finding 1: 200 { result: {} } (missing id) or mismatched id must not count as verified version details
    const hEmptyObj = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      versionDetails: { [V1_UUID]: {} },
      onPostDeployments: async () => cfOk({ id: "dep-4" }),
    });
    const depEmptyObj = await hEmptyObj.bound.submit(
      hEmptyObj.queue,
      "deployVersion",
      { versions: [{ versionId: V1_UUID, percentage: 100 }], baseline: {} },
      FENCE,
    );
    await expect(hEmptyObj.applyWithCleanup(depEmptyObj)).rejects.toThrow(/version details unavailable/);

    const hWrongId = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      versionDetails: { [V1_UUID]: { id: V2_UUID, number: 2 } },
      onPostDeployments: async () => cfOk({ id: "dep-5" }),
    });
    const depWrongId = await hWrongId.bound.submit(
      hWrongId.queue,
      "deployVersion",
      { versions: [{ versionId: V1_UUID, percentage: 100 }], baseline: {} },
      FENCE,
    );
    await expect(hWrongId.applyWithCleanup(depWrongId)).rejects.toThrow(/version details unavailable/);
  });

  it("distinguishes already-applied vs pending DO migrations in rollbackDeployment (Pass 10 Finding 2)", async () => {
    const V3_UUID = "33333333-3333-4333-8333-333333333333";

    // 1. Canary rollback to active stable version carrying already-applied DO migration succeeds
    const hCanary = createHarness({ workerId: WORKER_ID });
    const canaryBodies: unknown[] = [];
    stubSingleWorker({
      workerId: WORKER_ID,
      deployments: [
        { id: "dep-canary", versions: [{ version_id: V1_UUID, percentage: 80 }, { version_id: V2_UUID, percentage: 20 }] },
      ],
      versions: [{ id: V1_UUID, number: 1 }, { id: V2_UUID, number: 2 }],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1, migration_tag: "v1", migrations: { new_classes: ["CounterDO"], new_tag: "v1" } },
        [V2_UUID]: { id: V2_UUID, number: 2, migration_tag: "v1" },
      },
      onPostDeployments: async (ctx) => {
        canaryBodies.push(await ctx.json());
        return cfOk({ id: "44444444-4444-4444-8444-444444444441" });
      },
    });
    const rbCanary = await hCanary.bound.submit(
      hCanary.queue,
      "rollbackDeployment",
      { versionId: V1_UUID, baseline: { activeDeploymentId: "dep-canary" } },
      FENCE,
    );
    await hCanary.applyWithCleanup(rbCanary);
    expect(canaryBodies).toEqual([{ strategy: "percentage", versions: [{ version_id: V1_UUID, percentage: 100 }] }]);

    // 2. Historical rollback to previously deployed version with matching migration_tag succeeds when no newer migration superseded it
    const hHist = createHarness({ workerId: WORKER_ID });
    const histBodies: unknown[] = [];
    stubSingleWorker({
      workerId: WORKER_ID,
      deployments: [
        { id: "dep-2", versions: [{ version_id: V2_UUID, percentage: 100 }] },
        { id: "dep-1", versions: [{ version_id: V1_UUID, percentage: 100 }] },
      ],
      versions: [{ id: V1_UUID, number: 1 }, { id: V2_UUID, number: 2 }],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1, migration_tag: "v1", migrations: { new_classes: ["CounterDO"], new_tag: "v1" } },
        [V2_UUID]: { id: V2_UUID, number: 2, migration_tag: "v1" },
      },
      onPostDeployments: async (ctx) => {
        histBodies.push(await ctx.json());
        return cfOk({ id: "44444444-4444-4444-8444-444444444442" });
      },
    });
    const rbHist = await hHist.bound.submit(
      hHist.queue,
      "rollbackDeployment",
      { versionId: V1_UUID, baseline: { activeDeploymentId: "dep-2" } },
      FENCE,
    );
    await hHist.applyWithCleanup(rbHist);
    expect(histBodies).toEqual([{ strategy: "percentage", versions: [{ version_id: V1_UUID, percentage: 100 }] }]);

    // 3. Rollback across a newer DO migration tag (v2 active, rolling back to v1) is still rejected
    const hSuperseded = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      deployments: [
        { id: "dep-2", versions: [{ version_id: V2_UUID, percentage: 100 }] },
        { id: "dep-1", versions: [{ version_id: V1_UUID, percentage: 100 }] },
      ],
      versions: [{ id: V1_UUID, number: 1 }, { id: V2_UUID, number: 2 }],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1, migration_tag: "v1", migrations: { new_classes: ["CounterDO"], new_tag: "v1" } },
        [V2_UUID]: { id: V2_UUID, number: 2, migration_tag: "v2", migrations: { deleted_classes: ["CounterDO"], old_tag: "v1", new_tag: "v2" } },
      },
      onPostDeployments: async () => cfOk({ id: "44444444-4444-4444-8444-444444444443" }),
    });
    const rbSuperseded = await hSuperseded.bound.submit(
      hSuperseded.queue,
      "rollbackDeployment",
      { versionId: V1_UUID, baseline: { activeDeploymentId: "dep-2" } },
      FENCE,
    );
    await expect(hSuperseded.applyWithCleanup(rbSuperseded)).rejects.toThrow(/carries Durable Object migrations/);

    // 4. Never-deployed version carrying DO migrations is still rejected on rollbackDeployment
    const hPending = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      deployments: [{ id: "dep-1", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
      versions: [{ id: V1_UUID, number: 1 }, { id: V3_UUID, number: 3 }],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1 },
        [V3_UUID]: { id: V3_UUID, number: 3, migrations: { new_classes: ["PendingDO"], new_tag: "v2" } },
      },
      onPostDeployments: async () => cfOk({ id: "44444444-4444-4444-8444-444444444444" }),
    });
    const rbPending = await hPending.bound.submit(
      hPending.queue,
      "rollbackDeployment",
      { versionId: V3_UUID, baseline: { activeDeploymentId: "dep-1" } },
      FENCE,
    );
    await expect(hPending.applyWithCleanup(rbPending)).rejects.toThrow(/carries Durable Object migrations/);

    // 5. Pass 60 Finding 1: deployment drift between baseline check and migration validation rejects instead of overwriting newer split
    for (const action of ["deployVersion", "rollbackDeployment"] as const) {
      let getDeploymentsCalls = 0;
      let postDeploymentsCalls = 0;
      const hDrift = createHarness({ workerId: WORKER_ID });
      stubSingleWorker({
        workerId: WORKER_ID,
        versions: [{ id: V1_UUID, number: 1 }, { id: V2_UUID, number: 2 }, { id: V3_UUID, number: 3 }],
        versionDetails: {
          [V1_UUID]: { id: V1_UUID, number: 1, migration_tag: "v1", migrations: { new_classes: ["CounterDO"], new_tag: "v1" } },
          [V2_UUID]: { id: V2_UUID, number: 2, migration_tag: "v1" },
          [V3_UUID]: { id: V3_UUID, number: 3, migration_tag: "v1" },
        },
        onGetDeployments: () => {
          getDeploymentsCalls += 1;
          if (getDeploymentsCalls === 1) {
            return cfOk({ deployments: [{ id: "dep-1", versions: [{ version_id: V1_UUID, percentage: 80 }, { version_id: V2_UUID, percentage: 20 }] }] });
          }
          // Newer split still includes V1_UUID so isApplied would have returned true without comparing deployment ID
          return cfOk({ deployments: [{ id: "dep-2", versions: [{ version_id: V1_UUID, percentage: 50 }, { version_id: V3_UUID, percentage: 50 }] }] });
        },
        onPostDeployments: async () => {
          postDeploymentsCalls += 1;
          return cfOk({ id: "44444444-4444-4444-8444-444444444444" });
        },
      });
      const driftId = action === "deployVersion"
        ? await hDrift.bound.submit(
            hDrift.queue,
            "deployVersion",
            { versions: [{ versionId: V1_UUID, percentage: 100 }], baseline: { activeDeploymentId: "dep-1" } },
            FENCE,
          )
        : await hDrift.bound.submit(
            hDrift.queue,
            "rollbackDeployment",
            { versionId: V1_UUID, baseline: { activeDeploymentId: "dep-1" } },
            FENCE,
          );
      await expect(hDrift.applyWithCleanup(driftId)).rejects.toThrow(/active deployment changed after approval/);
      expect(getDeploymentsCalls).toBe(2);
      expect(postDeploymentsCalls).toBe(0);
    }

    // 6. Pass 61 Finding 1: plain-version deployment drift during target-version reads is caught before POST
    for (const action of ["deployVersion", "rollbackDeployment"] as const) {
      let currentDepId = "dep-1";
      let getVersionCalls = 0;
      let getDeploymentsCalls = 0;
      let postDeploymentsCalls = 0;
      const hPlain = createHarness({ workerId: WORKER_ID });
      stubSingleWorker({
        workerId: WORKER_ID,
        versions: [{ id: V1_UUID, number: 1 }, { id: V2_UUID, number: 2 }],
        onGetVersion: (_ctx, versionId) => {
          getVersionCalls += 1;
          currentDepId = "dep-2";
          return cfOk({ id: versionId, number: versionId === V1_UUID ? 1 : 2 });
        },
        onGetDeployments: () => {
          getDeploymentsCalls += 1;
          return cfOk({ deployments: [{ id: currentDepId, versions: [{ version_id: V2_UUID, percentage: 100 }] }] });
        },
        onPostDeployments: async () => {
          postDeploymentsCalls += 1;
          return cfOk({ id: "44444444-4444-4444-8444-444444444444" });
        },
      });
      const plainId = action === "deployVersion"
        ? await hPlain.bound.submit(hPlain.queue, "deployVersion", { versions: [{ versionId: V1_UUID, percentage: 100 }], baseline: { activeDeploymentId: "dep-1" } }, FENCE)
        : await hPlain.bound.submit(hPlain.queue, "rollbackDeployment", { versionId: V1_UUID, baseline: { activeDeploymentId: "dep-1" } }, FENCE);
      await expect(hPlain.applyWithCleanup(plainId)).rejects.toThrow(/active deployment changed after approval/);
      expect(getVersionCalls).toBe(1);
      expect(getDeploymentsCalls).toBe(1);
      expect(postDeploymentsCalls).toBe(0);
    }
  });

  it("preserves pinned subdomain flags, marks conflicts indeterminate, and infers text/plain for _headers and _redirects (Pass 11)", async () => {
    // Finding 1: pinned Worker has previews_enabled: true (omits enabled), legacy /subdomain conflicts with previews_enabled: false
    const hConflict = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      workerExtra: { subdomain: { previews_enabled: true } },
      subdomain: { enabled: true, previews_enabled: false },
    });
    const conflictSub = await fetchWorkerSubdomainSnapshot(requireBoundHost(hConflict.host));
    expect(conflictSub.enabled).toBe(true);
    expect(conflictSub.previewsEnabled).toBeNull();
    expect(conflictSub.previewsEnabledIndeterminate).toBe(true);
    expect(resolveEffectivePreviewsEnabled(conflictSub)).toBeNull();

    // Finding 1 (non-conflicting fill): pinned has previews_enabled: true, legacy agrees on previews_enabled and fills missing enabled: true
    const hFill = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      workerExtra: { subdomain: { previews_enabled: true } },
      subdomain: { enabled: true, previews_enabled: true },
    });
    const fillSub = await fetchWorkerSubdomainSnapshot(requireBoundHost(hFill.host));
    expect(fillSub.enabled).toBe(true);
    expect(fillSub.previewsEnabled).toBe(true);
    expect(resolveEffectivePreviewsEnabled(fillSub)).toBe(true);

    // Complete modern subdomain { enabled: false, previews_enabled: false } still checks legacy /subdomain and fails closed on disagreement
    const hCompleteConflict = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      workerExtra: { subdomain: { enabled: false, previews_enabled: false } },
      subdomain: { enabled: false, previews_enabled: true },
    });
    const completeConflictSub = await fetchWorkerSubdomainSnapshot(requireBoundHost(hCompleteConflict.host));
    expect(completeConflictSub.enabled).toBe(false);
    expect(completeConflictSub.previewsEnabled).toBeNull();
    expect(completeConflictSub.previewsEnabledIndeterminate).toBe(true);
    expect(resolveEffectivePreviewsEnabled(completeConflictSub)).toBeNull();
    const uploadCompleteConflict = await captureUploadPayload(hCompleteConflict.files);
    const idCompleteConflict = await hCompleteConflict.bound.submit(
      hCompleteConflict.queue,
      "uploadVersion",
      { ...uploadCompleteConflict, autoApproved: true, baseline: { latestVersionId: V1_UUID } },
      FENCE,
    );
    await expect(hCompleteConflict.applyWithCleanup(idCompleteConflict)).rejects.toThrow(/workers\.dev preview URLs are enabled or unknown/);

    // Finding 3 + Pass 104 Finding 1: exact _headers and _redirects infer text/plain (and reject non-text/plain), while nested paths are ordinary modules
    expect(inferModuleContentType({ filename: "_headers" })).toBe("text/plain");
    expect(inferModuleContentType({ filename: "_redirects" })).toBe("text/plain");
    expect(inferModuleContentType({ filename: "_redirects", contentType: "text/plain; charset=utf-8" })).toBe("text/plain");
    expect(inferModuleContentType({ filename: "assets/_headers" })).toBe("application/octet-stream");
    expect(inferModuleContentType({ filename: "static/_redirects" })).toBe("application/octet-stream");
    expect(() => inferModuleContentType({ filename: "_headers", contentType: "application/octet-stream" })).toThrow(/Static-asset rule module "_headers" must use content type "text\/plain"/i);
    expect(() => inferModuleContentType({ filename: "_redirects", contentType: "application/javascript" })).toThrow(/Static-asset rule module "_redirects" must use content type "text\/plain"/i);

    // Pass 23 Finding 1: single provider-supported MIME list for inference, validation, and transport
    expect(inferModuleContentType({ filename: "styles.css" })).toBe("application/octet-stream");
    expect(inferModuleContentType({ filename: "page.html" })).toBe("application/octet-stream");
    expect(() => inferModuleContentType({ filename: "styles.css", contentType: "text/css" })).toThrow(/Unsupported Cloudflare Worker module content type "text\/css"/);
    expect(() => inferModuleContentType({ filename: "page.html", contentType: "text/html" })).toThrow(/Unsupported Cloudflare Worker module content type "text\/html"/);
    expect(() =>
      validateUploadVersionInput({
        mainModule: "index.js",
        modules: [
          { filename: "index.js", content: "export default {};" },
          { filename: "styles.css", content: "body{}", contentType: "text/css" as never },
        ],
      }),
    ).toThrow(/Unsupported Cloudflare Worker module content type "text\/css"/);
  });

  it("fails closed on non-empty deployments without valid id and checks metadata+modules byte limit before staging (Pass 12)", async () => {
    // Finding 1a: empty deployments array returns null
    const hEmpty = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({ workerId: WORKER_ID, deployments: [] });
    await expect(fetchActiveDeploymentId(requireBoundHost(hEmpty.host))).resolves.toBeNull();

    // Finding 1b: non-empty deployments list missing `id` fails closed instead of returning null
    const hMissingId = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      onGetDeployments: () => cfOk({ deployments: [{ versions: [{ version_id: V1_UUID, percentage: 100 }] }] }),
    });
    await expect(fetchActiveDeploymentId(requireBoundHost(hMissingId.host))).rejects.toThrow(/missing a valid active deployment ID/);

    // Finding 1c: non-empty deployments list with blank `id` fails closed
    const hBlankId = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      onGetDeployments: () => cfOk({ deployments: [{ id: "   ", versions: [{ version_id: V1_UUID, percentage: 100 }] }] }),
    });
    await expect(fetchActiveDeploymentId(requireBoundHost(hBlankId.host))).rejects.toThrow(/missing a valid active deployment ID/);

    // Finding 1d: deployVersion apply fails closed when active deployment list has no valid id (never matches null === null)
    const hApplyDrift = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      versionDetails: { [V1_UUID]: { id: V1_UUID, number: 1 } },
      onGetDeployments: () => cfOk({ deployments: [{ versions: [{ version_id: V1_UUID, percentage: 100 }] }] }),
      onPostDeployments: async () => cfOk({ id: "44444444-4444-4444-8444-444444444444" }),
    });
    const dep = await hApplyDrift.bound.submit(
      hApplyDrift.queue,
      "deployVersion",
      { versions: [{ versionId: V1_UUID, percentage: 100 }], baseline: { activeDeploymentId: null } },
      FENCE,
    );
    await expect(hApplyDrift.applyWithCleanup(dep)).rejects.toThrow(/missing a valid active deployment ID/);

    // Finding 3: validateUploadVersionInput rejects when modules fit <= 10 MiB but metadata + modules exceed 10 MiB
    const nearLimit = "a".repeat(MAX_UPLOAD_TOTAL_BYTES - 10);
    expect(() =>
      validateUploadVersionInput(
        {
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: nearLimit }],
          message: "metadata pushes total over 10 MiB",
        },
        SCRIPT_NAME,
      ),
    ).toThrow(/metadata \+ modules.*exceeds/);
  });

  it("ignores migration_tag in upload runtime settings projection (Pass 13)", () => {
    const validated = validateUploadVersionInput(
      {
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default {};" }],
      },
      SCRIPT_NAME,
    );
    const projected = projectUploadRuntimeSettings(
      {
        compatibility_date: "2026-01-15",
        migration_tag: "v1",
      },
      validated,
    );
    expect(projected.unmodeledDroppedKeys).toEqual([]);
    expect(projected.runtimeChangedKeys).toEqual([]);
    expect(projected.clearedRuntimeKeys).toEqual([]);
    expect(projected.outgoingSettings).toEqual({ compatibility_date: "2026-01-15" });
  });

  it("keeps pre-dispatch lease expiry retryable and preserves staged upload modules until terminal outcome (Pass 47 Finding 2)", async () => {
    let attempt = 0;
    const h = createHarness({
      workerId: WORKER_ID,
      withExclusiveWorkerMutationLock: async (fn) => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error("Cloudflare Worker mutation lock for uploadVersion expired before request dispatch; retry the action.");
        }
        return await fn(async () => {});
      },
    });
    let uploadedMetadata: Record<string, unknown> | undefined;
    stubSingleWorker({
      workerId: WORKER_ID,
      subdomain: { enabled: false, previews_enabled: false },
      versions: [{ id: V1_UUID, number: 1 }],
      onPostVersions: async (ctx) => {
        uploadedMetadata = (await readMockVersionUpload(ctx)).metadata;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const upload = await captureUploadPayload(h.files);
    const fileRef = upload.modules[0]!.file;
    const actionId = await h.bound.submit(
      h.queue,
      "uploadVersion",
      {
        ...upload,
        autoApproved: true,
        baseline: { latestVersionId: V1_UUID, subdomainEnabled: false, previewsEnabled: false },
      },
      FENCE,
    );
    // First apply fails with a retryable non-ActionApplyError (pre-dispatch lease expiry):
    // journal stays pending and staged module file is NOT deleted by cleanupAfterAction.
    await expect(h.applyWithCleanup(actionId)).rejects.toThrow(/expired before request dispatch/);
    expect(h.journal.get(actionId)?.state).toBe("pending");
    await expect(h.files.read(fileRef)).resolves.toBeInstanceOf(Uint8Array);
    // Retrying the same approved uploadVersion action succeeds using the preserved staged module,
    // and then releases the module blob on terminal applied state.
    await h.applyWithCleanup(actionId);
    expect(h.journal.wasApplied(actionId)).toBe(true);
    expect(uploadedMetadata?.["main_module"]).toBe("index.js");
    await expect(h.files.read(fileRef)).rejects.toThrow();
  });

  it("rejects non-ES-module mainModule MIME types while allowing text and binary auxiliary modules (Pass 50 Finding 3)", () => {
    // Non-executable / non-ES-module mainModule entrypoints fail validation before staging.
    expect(() =>
      validateUploadVersionInput(
        {
          mainModule: "readme.txt",
          modules: [{ filename: "readme.txt", content: "not a worker module" }],
        },
        SCRIPT_NAME,
      ),
    ).toThrow(/must use an ES module contentType/i);
    expect(() =>
      validateUploadVersionInput(
        {
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};", contentType: "text/plain" }],
        },
        SCRIPT_NAME,
      ),
    ).toThrow(/must use an ES module contentType/i);
    expect(() =>
      validateUploadVersionInput(
        {
          mainModule: "legacy.js",
          modules: [{ filename: "legacy.js", content: "addEventListener('fetch', () => {});", contentType: "application/javascript" }],
        },
        SCRIPT_NAME,
      ),
    ).toThrow(/must use an ES module contentType/i);
    expect(() =>
      validateUploadVersionInput(
        {
          mainModule: "helper.wasm",
          modules: [{ filename: "helper.wasm", contentBase64: "AGFzbQEAAA==", contentType: "application/wasm" }],
        },
        SCRIPT_NAME,
      ),
    ).toThrow(/must use an ES module contentType/i);
    expect(() =>
      validateUploadVersionInput(
        {
          mainModule: "data.bin",
          modules: [{ filename: "data.bin", contentBase64: "AAAA", contentType: "application/octet-stream" }],
        },
        SCRIPT_NAME,
      ),
    ).toThrow(/must use an ES module contentType/i);

    // Positive controls: ES module mainModule (application/javascript+module or text/javascript+module)
    // alongside text/plain, application/wasm, and application/octet-stream auxiliary modules succeeds.
    const validApp = validateUploadVersionInput(
      {
        mainModule: "index.js",
        modules: [
          { filename: "index.js", content: "export default { fetch() { return new Response('ok'); } };" },
          { filename: "readme.txt", content: "hello" },
          { filename: "helper.wasm", contentBase64: "AGFzbQEAAA==" },
          { filename: "data.bin", contentBase64: "AAAA" },
        ],
      },
      SCRIPT_NAME,
    );
    expect(validApp.mainModule).toBe("index.js");
    expect(validApp.modules.map((m) => [m.filename, m.contentType])).toEqual([
      ["index.js", "application/javascript+module"],
      ["readme.txt", "text/plain"],
      ["helper.wasm", "application/wasm"],
      ["data.bin", "application/octet-stream"],
    ]);

    const validText = validateUploadVersionInput(
      {
        mainModule: "index.mjs",
        modules: [
          { filename: "index.mjs", content: "export default {};", contentType: "text/javascript+module" },
          { filename: "notes.txt", content: "auxiliary text" },
        ],
      },
      SCRIPT_NAME,
    );
    expect(validText.modules[0]?.contentType).toBe("text/javascript+module");
  });

  it("flags 100-version rollback window displacement, enforces pre-dispatch recheck, and surfaces Upload handle on upload cards (Pass 57 Findings 1 & 3)", async () => {
    const makeDeployableVersions = (count: number, oldestId?: string) =>
      Array.from({ length: count }, (_, i) => ({
        id:
          i === 0
            ? V1_UUID
            : i === count - 1 && oldestId
              ? oldestId
              : `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        number: count - i,
      }));
    const OLDEST_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const OLDEST_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    const INELIGIBLE_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const mixed99Deployable = makeDeployableVersions(99, OLDEST_A);
    // resolveDisplacedRollbackVersion boundary & mixed-inventory checks
    expect(resolveDisplacedRollbackVersion(makeDeployableVersions(99))).toBeUndefined();
    expect(resolveDisplacedRollbackVersion(makeDeployableVersions(100, OLDEST_A))).toBe(OLDEST_A);
    expect(resolveDisplacedRollbackVersion(mixed99Deployable, [{ id: INELIGIBLE_ID, number: 100 }, ...mixed99Deployable])).toBe(OLDEST_A);
    expect(resolveDisplacedRollbackVersion(mixed99Deployable, [...mixed99Deployable, { id: INELIGIBLE_ID, number: 0 }])).toBeUndefined();
    expect(resolveDisplacedRollbackVersion(mixed99Deployable, makeDeployableVersions(10))).toBe("unknown");
    expect(resolveDisplacedRollbackVersion([...makeDeployableVersions(99), { number: 1 } as never])).toBe("unknown");
    expect(resolveDisplacedRollbackVersion(mixed99Deployable, [{ number: 100 } as never, ...mixed99Deployable])).toBe("unknown");
    expect(resolveDisplacedRollbackVersion(null)).toBe("unknown");
    // resolveDisplacedRetentionVersion tracks the 100th unfiltered version separately from deployability
    expect(resolveDisplacedRetentionVersion(makeDeployableVersions(99))).toBeUndefined();
    expect(resolveDisplacedRetentionVersion(makeDeployableVersions(100, OLDEST_A))).toBe(OLDEST_A);
    expect(resolveDisplacedRetentionVersion([...mixed99Deployable, { id: INELIGIBLE_ID, number: 0 }])).toBe(INELIGIBLE_ID);
    expect(resolveDisplacedRetentionVersion(null)).toBe("unknown");
    expect(resolveDisplacedRetentionVersion([...makeDeployableVersions(99), { number: 1 } as never])).toBe("unknown");
    // 1. Auto-approved upload succeeds at 99 deployable versions and omits Upload handle / Rollback window impact when absent
    const paginateItems = (all: readonly { id: string; number: number }[]) => (ctx: { url: URL }) => {
      const page = Math.max(1, Number(ctx.url.searchParams.get("page") ?? "1") || 1);
      const perPage = Math.max(1, Number(ctx.url.searchParams.get("per_page") ?? "100") || 100);
      return cfOk({ items: all.slice((page - 1) * perPage, page * perPage) });
    };
    let deployableResp: (ctx: { url: URL }) => Response = paginateItems(makeDeployableVersions(99));
    let unfilteredResp: ((ctx: { url: URL }) => Response) | null = null;
    let uploaded = 0;
    const h = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      onGetVersions: (ctx, isModern) => {
        if (!isModern) {
          if (ctx.url.searchParams.get("deployable") === "true") return deployableResp(ctx);
          if (ctx.url.searchParams.get("per_page") !== "1") return (unfilteredResp ?? deployableResp)(ctx);
        }
        return undefined;
      },
      onPostVersions: () => {
        uploaded += 1;
        return cfOk({ id: V2_UUID });
      },
    });
    const baseUpload = await captureUploadPayload(h.files);
    const id99 = await h.bound.submit(
      h.queue,
      "uploadVersion",
      { ...baseUpload, autoApproved: true, baseline: { latestVersionId: V1_UUID } },
      FENCE,
    );
    const card99 = JSON.stringify(h.submitted.find((s) => s.id === id99)?.description);
    expect(card99).not.toContain("Upload handle");
    expect(card99).not.toContain("Rollback window");
    expect(card99).not.toContain("Rollback window impact");
    await h.applyWithCleanup(id99);
    expect(uploaded).toBe(1);

    // 2. Auto-approved upload refuses at dispatch if live deployable versions hit 100 mid-flight
    deployableResp = paginateItems(makeDeployableVersions(100, OLDEST_A));
    const upload2 = await captureUploadPayload(h.files);
    const idAuto100 = await h.bound.submit(
      h.queue,
      "uploadVersion",
      { ...upload2, autoApproved: true, baseline: { latestVersionId: V1_UUID } },
      FENCE,
    );
    let auto100Err = "";
    try {
      await h.applyWithCleanup(idAuto100);
    } catch (e) {
      auto100Err = e instanceof Error ? e.message : String(e);
    }
    expect(auto100Err).toMatch(/100-version rollback window would displace the oldest deployable version/);
    expect(auto100Err).not.toContain(OLDEST_A);
    expect(uploaded).toBe(1);

    // 3. Auto-approved upload refuses fail-closed if live deployable versions query fails with 404 or omits result.items (Pass 58 Finding 2)
    deployableResp = () => cfNotFound("versions unavailable");
    const upload3 = await captureUploadPayload(h.files);
    const idAutoUnknown = await h.bound.submit(
      h.queue,
      "uploadVersion",
      { ...upload3, autoApproved: true, baseline: { latestVersionId: V1_UUID } },
      FENCE,
    );
    await expect(h.applyWithCleanup(idAutoUnknown)).rejects.toThrow(/unverified oldest deployable version/);
    deployableResp = () => cfOk({});
    const upload3b = await captureUploadPayload(h.files);
    const idAutoMissingItems = await h.bound.submit(
      h.queue,
      "uploadVersion",
      { ...upload3b, autoApproved: true, baseline: { latestVersionId: V1_UUID } },
      FENCE,
    );
    await expect(h.applyWithCleanup(idAutoMissingItems)).rejects.toThrow(/unverified oldest deployable version/);
    expect(uploaded).toBe(1);

    // 4. Manually approved uploadVersionConfig with matching displacedRollbackVersion surfaces Upload handle and generic Rollback window impact without leaking live version UUID (Pass 58 Finding 1)
    deployableResp = paginateItems(makeDeployableVersions(100, OLDEST_A));
    const provId = allocateProvisionalVersionId(h.host.versionIds!);
    const upload4 = await captureUploadPayload(h.files);
    const idManualMatch = await h.bound.submit(
      h.queue,
      "uploadVersionConfig",
      {
        ...upload4,
        provisionalVersionId: provId,
        displacedRollbackVersion: OLDEST_A,
        autoApproved: false,
        baseline: { latestVersionId: V1_UUID },
      },
      FENCE,
    );
    const cardManual = JSON.stringify(h.submitted.find((s) => s.id === idManualMatch)?.description);
    expect(cardManual).toContain("Upload handle");
    expect(cardManual).toContain(provId);
    expect(cardManual).toContain("Rollback window");
    expect(cardManual).toContain(`100-version rollback window is full; uploading will displace deployable version ${OLDEST_A}.`);
    expect(cardManual).not.toContain("Rollback window impact");
    await h.applyWithCleanup(idManualMatch);
    expect(uploaded).toBe(2);

    // 5. Manually approved uploadVersionConfig refuses without leaking live version UUID if the displaced version ID drifted before dispatch, and unknown card wording is surfaced
    deployableResp = paginateItems(makeDeployableVersions(100, OLDEST_B));
    const upload5 = await captureUploadPayload(h.files);
    const idManualDrift = await h.bound.submit(
      h.queue,
      "uploadVersionConfig",
      {
        ...upload5,
        displacedRollbackVersion: OLDEST_A,
        autoApproved: false,
        baseline: { latestVersionId: V1_UUID },
      },
      FENCE,
    );
    let driftErr = "";
    try {
      await h.applyWithCleanup(idManualDrift);
    } catch (e) {
      driftErr = e instanceof Error ? e.message : String(e);
    }
    expect(driftErr).toMatch(/100-version rollback window would displace a different oldest deployable version than staged/);
    expect(driftErr).not.toContain(OLDEST_B);
    expect(uploaded).toBe(2);

    const upload6 = await captureUploadPayload(h.files);
    const idUnknownCard = await h.bound.submit(
      h.queue,
      "uploadVersionConfig",
      {
        ...upload6,
        displacedRollbackVersion: "unknown",
        autoApproved: false,
        baseline: { latestVersionId: V1_UUID },
      },
      FENCE,
    );
    const cardUnknown = JSON.stringify(h.submitted.find((s) => s.id === idUnknownCard)?.description);
    expect(cardUnknown).toContain("Rollback window");
    expect(cardUnknown).toContain("Could not verify the 100-version rollback window; uploading may displace the oldest deployable version.");
    expect(cardUnknown).not.toContain("Rollback window impact");

    // 6. Mixed inventory (99 deployable + 1 newer ineligible version = 100 unfiltered) refuses auto-approved upload because 100th is oldest deployable
    deployableResp = paginateItems(mixed99Deployable);
    unfilteredResp = paginateItems([{ id: INELIGIBLE_ID, number: 100 }, ...mixed99Deployable]);
    const upload7 = await captureUploadPayload(h.files);
    const idMixedDisplaced = await h.bound.submit(
      h.queue,
      "uploadVersion",
      { ...upload7, autoApproved: true, baseline: { latestVersionId: V1_UUID } },
      FENCE,
    );
    await expect(h.applyWithCleanup(idMixedDisplaced)).rejects.toThrow(/100-version rollback window would displace the oldest deployable version/);
    expect(uploaded).toBe(2);

    // 7. Mixed inventory (99 deployable + 1 ineligible 100th version) refuses auto-approved upload for version retention, while manual approval with matching displacedRetentionVersion succeeds and drift refuses
    unfilteredResp = paginateItems([...mixed99Deployable, { id: INELIGIBLE_ID, number: 0 }]);
    const upload8 = await captureUploadPayload(h.files);
    const idMixedRetentionAuto = await h.bound.submit(
      h.queue,
      "uploadVersion",
      { ...upload8, autoApproved: true, baseline: { latestVersionId: V1_UUID } },
      FENCE,
    );
    await expect(h.applyWithCleanup(idMixedRetentionAuto)).rejects.toThrow(/100-version retention window would make the oldest version eligible for deletion/);
    expect(uploaded).toBe(2);

    const upload8Manual = await captureUploadPayload(h.files);
    const idMixedRetentionManual = await h.bound.submit(
      h.queue,
      "uploadVersionConfig",
      { ...upload8Manual, displacedRetentionVersion: INELIGIBLE_ID, settings: { cache_options: { enabled: true } }, autoApproved: false, baseline: { latestVersionId: V1_UUID } },
      FENCE,
    );
    const cardRetentionManual = JSON.stringify(h.submitted.find((s) => s.id === idMixedRetentionManual)?.description);
    expect(cardRetentionManual).toContain("Version retention");
    expect(cardRetentionManual).toContain(`100-version retention window is full; uploading makes older undeployed version ${INELIGIBLE_ID} eligible for deletion.`);
    expect(cardRetentionManual).toContain("CacheW zone");
    expect(cardRetentionManual).toContain("Enabling cache_options can provision an account-level cloudflare.app zone");
    expect(cardRetentionManual).not.toContain("Rollback window");
    await h.applyWithCleanup(idMixedRetentionManual);
    expect(uploaded).toBe(3);

    // 7b. 0 deployable + 100 non-deployable versions also refuses auto-approved upload on version retention
    deployableResp = paginateItems([]);
    unfilteredResp = paginateItems(makeDeployableVersions(100, OLDEST_A));
    const upload8ZeroDep = await captureUploadPayload(h.files);
    const idZeroDepAuto = await h.bound.submit(
      h.queue,
      "uploadVersion",
      { ...upload8ZeroDep, autoApproved: true, baseline: { latestVersionId: V1_UUID } },
      FENCE,
    );
    await expect(h.applyWithCleanup(idZeroDepAuto)).rejects.toThrow(/100-version retention window would make the oldest version eligible for deletion/);
    expect(uploaded).toBe(3);

    // 8. Unpaginated deployable=true + server-capped unfiltered pagination (20 items/page with omitted result_info) detects displacement
    const cappedUnfiltered = [{ id: INELIGIBLE_ID, number: 100 }, ...mixed99Deployable];
    const paginate20 = (all: readonly { id: string; number: number }[]) => (ctx: { url: URL }) => {
      const page = Number(ctx.url.searchParams.get("page") ?? "1");
      const cap = Math.min(20, Number(ctx.url.searchParams.get("per_page") ?? "20"));
      return cfOk({ items: all.slice((page - 1) * cap, page * cap) });
    };
    deployableResp = () => cfOk({ items: mixed99Deployable });
    unfilteredResp = paginate20(cappedUnfiltered);
    const upload9 = await captureUploadPayload(h.files);
    const idCapped = await h.bound.submit(
      h.queue,
      "uploadVersion",
      { ...upload9, autoApproved: true, baseline: { latestVersionId: V1_UUID } },
      FENCE,
    );
    await expect(h.applyWithCleanup(idCapped)).rejects.toThrow(/100-version rollback window would displace the oldest deployable version/);
    expect(uploaded).toBe(3);
  });

  it("validates created-worker receipt replay and pending-creation action fence bridging locally (Pass 58 Finding 3)", () => {
    const receipt = {
      userObjectId: "user-1",
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      authorityId: "auth-1",
      creationFence: "pending-worker:nonce-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      access: "edit" as const,
    };
    expect(validateCreatedWorkerReceiptReplay(receipt, "user-1", ACCOUNT_ID, SCRIPT_NAME, "edit")).toBe(receipt);
    expect(() => validateCreatedWorkerReceiptReplay(receipt, "user-2", ACCOUNT_ID, SCRIPT_NAME, "edit")).toThrow(/another Cloudflare connection/);
    expect(() => validateCreatedWorkerReceiptReplay(receipt, "user-1", "ffffffffffffffffffffffffffffffff", SCRIPT_NAME, "edit")).toThrow(/already created in Cloudflare account/);
    expect(() => validateCreatedWorkerReceiptReplay(receipt, "user-1", ACCOUNT_ID, "other-worker", "edit")).toThrow(/does not match target Worker/);
    expect(() => validateCreatedWorkerReceiptReplay(receipt, "user-1", ACCOUNT_ID, SCRIPT_NAME, "admin")).toThrow(/already created with "edit" access/);

    expect(
      resolveCreatedWorkerActionFence({
        currentAuthority: "auth-1",
        recordFenceGeneration: "pending-worker:nonce-1",
        receipt,
        userObjectId: "user-1",
        accountId: ACCOUNT_ID,
      }),
    ).toBe("pending-worker:nonce-1");
    expect(
      resolveCreatedWorkerActionFence({
        currentAuthority: "auth-2",
        recordFenceGeneration: "pending-worker:nonce-1",
        receipt,
        userObjectId: "user-1",
        accountId: ACCOUNT_ID,
      }),
    ).toBe("auth-2");
    expect(
      resolveCreatedWorkerActionFence({
        currentAuthority: "auth-1",
        recordFenceGeneration: "pending-worker:other",
        receipt,
        userObjectId: "user-1",
        accountId: ACCOUNT_ID,
      }),
    ).toBe("auth-1");
  });

  it("projects upload runtime settings against modern vs legacy compiled specs (Pass 59 Finding 1)", () => {
    const validated = validateUploadVersionInput(
      { mainModule: "index.js", modules: [{ filename: "index.js", content: "export default {};" }] },
      SCRIPT_NAME,
    );
    const modernProjected = projectUploadRuntimeSettings(
      {
        compatibility_date: "2026-01-15",
        author_email: "dev@example.com",
        package_dependencies: [{ name: "lodash", installedVersion: "4.17.21" }],
      },
      validated,
      { source: "modern" },
    );
    expect(modernProjected.outgoingSettings).toEqual({ compatibility_date: "2026-01-15" });
    expect(modernProjected.unmodeledDroppedKeys).toEqual(["package_dependencies"]);

    const legacyProjected = projectUploadRuntimeSettings(
      {
        compatibility_date: "2026-01-15",
        logpush: true,
        observability: { enabled: true },
        tags: ["prod"],
        tail_consumers: [{ service: "tail" }],
      },
      validated,
      { source: "legacy" },
    );
    expect(legacyProjected.outgoingSettings).toEqual({ compatibility_date: "2026-01-15" });
    expect(legacyProjected.unmodeledDroppedKeys).toEqual([]);

    const modernWithUnexpectedScriptSetting = projectUploadRuntimeSettings(
      { compatibility_date: "2026-01-15", logpush: true },
      validated,
      { source: "modern" },
    );
    expect(modernWithUnexpectedScriptSetting.unmodeledDroppedKeys).toEqual(["logpush"]);

    // Pass 61 Finding 2: empty package_dependencies normalizes to absent while nonempty stays flagged
    const emptyPkgProjected = projectUploadRuntimeSettings(
      { compatibility_date: "2026-01-15", package_dependencies: [] },
      validated,
      { source: "modern" },
    );
    expect(emptyPkgProjected.outgoingSettings).toEqual({ compatibility_date: "2026-01-15" });
    expect(emptyPkgProjected.unmodeledDroppedKeys).toEqual([]);
    expect(extractLiveRuntimeSettings({ compatibility_date: "2026-01-15", package_dependencies: [] }, "modern").unmodeledKeys).toEqual([]);
    expect(extractLiveRuntimeSettings({ compatibility_date: "2026-01-15", package_dependencies: [{ name: "lodash" }] }, "modern").unmodeledKeys).toEqual(["package_dependencies"]);
  });

  it("validates binding inventory rows and sends normalized compatibility_flags across multipart and JSON fallback (Pass 62 Findings 1 & 2)", async () => {
    // Finding 1: extractVerifiedBindings rejects rows missing usable name or type
    expect(extractVerifiedBindings({ bindings: [] })).toEqual([]);
    expect(extractVerifiedBindings({ bindings: [{ name: "KV", type: "kv_namespace" }] })).toEqual([{ name: "KV", type: "kv_namespace" }]);
    expect(extractVerifiedBindings({ bindings: [{ name: "UNVERIFIED" }] })).toBeNull();
    expect(extractVerifiedBindings({ bindings: [{ name: "UNVERIFIED", type: "  " }] })).toBeNull();
    expect(extractVerifiedBindings({ bindings: [{ type: "kv_namespace" }] })).toBeNull();
    expect(extractVerifiedBindings({ bindings: [null] })).toBeNull();
    expect(extractVerifiedBindings({})).toBeNull();
    // Pass 81 Finding 2: read-only mapBindingSummaries skips null/non-object/malformed rows without throwing
    expect(mapBindingSummaries([null, undefined, 42, "bad", [], { name: "UNVERIFIED" }, { type: "kv_namespace" }, { name: "KV", type: "kv_namespace" }])).toEqual([
      { name: "KV", type: "kv_namespace" },
    ]);

    // Finding 1: collectLiveSecretNames fails closed when modern or settings bindings have malformed rows
    expect(collectLiveSecretNames([], { bindings: [] }, { bindings: [{ name: "UNVERIFIED" }] })).toBeNull();
    expect(collectLiveSecretNames([], { bindings: [{ name: "UNVERIFIED" }] }, { bindings: [] })).toBeNull();
    expect(collectLiveSecretNames(["S1"], {}, { bindings: [{ name: "S2", type: "secret_text" }] })).toEqual(["S1", "S2"]);

    // Pass 105 Finding 2: extractLegacyVersionResources validates version ID + resources.bindings array
    const vId = "00000001-0001-4000-8000-000000000001";
    expect(extractLegacyVersionResources({ id: vId.toUpperCase(), resources: { bindings: [{ name: "KV", type: "kv_namespace" }] } }, vId)).toEqual({
      bindings: [{ name: "KV", type: "kv_namespace" }],
    });
    expect(extractLegacyVersionResources({ id: "00000002-0002-4000-8000-000000000002", resources: { bindings: [] } }, vId)).toBeNull();
    expect(extractLegacyVersionResources({ id: vId, resources: {} }, vId)).toBeNull();
    expect(extractLegacyVersionResources({ id: vId, resources: { bindings: "not-array" } }, vId)).toBeNull();
    expect(extractLegacyVersionResources(null, vId)).toBeNull();
    expect(extractLegacyVersionResources({ id: vId, resources: { bindings: [] } }, null)).toBeNull();
    // Pass 106 Finding 1: selectVersionBindingsRaw falls back to legacy when modern omits bindings, without masking malformed modern bindings
    const legacyOk = { id: vId, resources: { bindings: [{ name: "KV", type: "kv_namespace" }] } };
    expect(selectVersionBindingsRaw({ id: vId, compatibility_date: "2026-01-15" }, legacyOk, vId)).toEqual({ bindings: [{ name: "KV", type: "kv_namespace" }] });
    expect(selectVersionBindingsRaw({ id: vId, bindings: [] }, legacyOk, vId)).toEqual({ id: vId, bindings: [] });
    expect(selectVersionBindingsRaw({ id: vId, bindings: "corrupt" }, legacyOk, vId)).toEqual({ id: vId, bindings: "corrupt" });
    expect(selectVersionBindingsRaw({ id: vId }, { id: vId, resources: {} }, vId)).toBeNull();
    expect(selectVersionBindingsRaw(null, legacyOk, vId)).toEqual({ bindings: [{ name: "KV", type: "kv_namespace" }] });

    // Finding 2: buildWorkerUploadMetadata uses outgoingSettings.compatibility_flags instead of raw duplicate compatibilityFlags
    const meta = buildWorkerUploadMetadata({
      mainModule: "index.js",
      keepBindings: true,
      compatibilityFlags: ["nodejs_compat", "nodejs_compat"],
      outgoingSettings: { compatibility_date: "2026-01-15", compatibility_flags: ["nodejs_compat"] },
    });
    expect(meta["compatibility_flags"]).toEqual(["nodejs_compat"]);

    // Finding 2: JSON fallback on 0-version Worker sends normalized outgoingSettings.compatibility_flags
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
    const upload = await captureUploadPayload(h.files);
    const id = await h.bound.submit(
      h.queue,
      "uploadVersion",
      {
        ...upload,
        compatibilityFlags: ["b_flag", "a_flag", "b_flag"],
        outgoingSettings: { compatibility_date: "2026-01-15", compatibility_flags: ["a_flag", "b_flag"] },
        keepBindings: true,
        autoApproved: false,
        baseline: { latestVersionId: null, latestVersionStatus: "empty", subdomainEnabled: false, previewsEnabled: false },
      },
      FENCE,
    );
    await h.applyWithCleanup(id);
    expect(modernBody?.["compatibility_flags"]).toEqual(["a_flag", "b_flag"]);
  });

  it("rechecks upload baseline after rollback-window lookup and keeps upload cards agnostic to live rollback-window fullness (Pass 63 Findings 1 & 2)", async () => {
    // Finding 1: if a concurrent upload advances latestVersionId during the deployable=true rollback-window lookup, baseline recheck rejects before POST
    const callOrder: string[] = [];
    let currentLatest = V1_UUID;
    let postCalls = 0;
    const h = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      subdomain: { enabled: false, previews_enabled: false },
      versions: [{ id: V1_UUID, number: 1 }],
      onGetVersions: (ctx, isModern) => {
        const page = Math.max(1, Number(ctx.url.searchParams.get("page") ?? "1") || 1);
        if (!isModern && ctx.url.searchParams.get("deployable") === "true") {
          callOrder.push("deployable");
          currentLatest = V2_UUID;
          return cfOk({ items: page === 1 ? [{ id: V1_UUID, number: 1 }] : [] });
        }
        if (!isModern && (ctx.url.searchParams.get("per_page") !== "1" || page > 1)) {
          return cfOk({ items: page === 1 ? [{ id: currentLatest, number: currentLatest === V1_UUID ? 1 : 2 }] : [] });
        }
        callOrder.push(isModern ? "latest-modern" : "latest-legacy");
        return isModern ? cfOk([{ id: currentLatest, number: currentLatest === V1_UUID ? 1 : 2 }]) : cfOk({ items: [{ id: currentLatest, number: currentLatest === V1_UUID ? 1 : 2 }] });
      },
      onPostVersions: () => {
        postCalls += 1;
        return cfOk({ id: V3_UUID, number: 3 });
      },
    });
    const upload = await captureUploadPayload(h.files);
    const id = await h.bound.submit(
      h.queue,
      "uploadVersion",
      {
        ...upload,
        autoApproved: true,
        baseline: { latestVersionId: V1_UUID, latestVersionStatus: "version", subdomainEnabled: false, previewsEnabled: false },
      },
      FENCE,
    );
    await expect(h.applyWithCleanup(id)).rejects.toThrow(/latest version changed after approval/);
    expect(callOrder[0]).toBe("deployable");
    expect(callOrder.slice(1).some((c) => c.startsWith("latest-"))).toBe(true);
    expect(postCalls).toBe(0);

    // Finding 2: uploadVersionConfig cards are identical regardless of displacedRollbackVersion (absent, UUID, or "unknown")
    const makeConfigCard = async (displacedRollbackVersion?: string) => {
      const up = await captureUploadPayload(h.files);
      const actionId = await h.bound.submit(
        h.queue,
        "uploadVersionConfig",
        {
          ...up,
          ...(displacedRollbackVersion !== undefined ? { displacedRollbackVersion } : {}),
          autoApproved: false,
          baseline: { latestVersionId: V1_UUID },
        },
        FENCE,
      );
      return JSON.stringify(h.submitted.find((s) => s.id === actionId)?.description);
    };
    const cardAbsent = await makeConfigCard(undefined);
    const cardFull = await makeConfigCard("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    const cardUnknown = await makeConfigCard("unknown");
    expect(cardAbsent).not.toContain("Rollback window");
    expect(cardFull).toContain("Rollback window");
    expect(cardFull).toContain("100-version rollback window is full; uploading will displace deployable version aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.");
    expect(cardUnknown).toContain("Rollback window");
    expect(cardUnknown).toContain("Could not verify the 100-version rollback window; uploading may displace the oldest deployable version.");
    expect(cardFull).not.toBe(cardAbsent);
    expect(cardUnknown).not.toBe(cardAbsent);
    expect(cardUnknown).not.toBe(cardFull);
    expect(cardAbsent).not.toContain("Could not verify");
  });

  it("re-verifies preview and baseline guards before 0-version JSON fallback POST (Pass 65 Finding 1)", async () => {
    for (const autoApproved of [true, false]) {
      const h = createHarness({ workerId: WORKER_ID });
      const liveSub = { enabled: false, previews_enabled: false };
      let modernPostCalls = 0;
      stubSingleWorker({
        workerId: WORKER_ID,
        subdomain: liveSub,
        versions: [],
        onPostVersions: (_ctx, isModern) => {
          if (!isModern) {
            // Version URLs become enabled while the first multipart POST is in flight.
            liveSub.previews_enabled = true;
            return cfNotFound("script not found");
          }
          modernPostCalls += 1;
          return cfOk({ id: V1_UUID, number: 1 });
        },
      });
      const up = await captureUploadPayload(h.files);
      const actionName = autoApproved ? "uploadVersion" : "uploadVersionConfig";
      const id = await h.bound.submit(
        h.queue,
        actionName,
        {
          ...up,
          isZeroVersion: true,
          autoApproved,
          baseline: { latestVersionId: null, latestVersionStatus: "empty", subdomainEnabled: false, previewsEnabled: false },
        },
        FENCE,
      );
      await expect(h.applyWithCleanup(id)).rejects.toThrow(
        autoApproved
          ? /workers\.dev preview URLs are enabled or unknown/
          : /subdomain settings changed after approval/,
      );
      expect(modernPostCalls).toBe(0);
    }
  });

  it("rechecks Admin token immediately before deleteScript dispatch and restarts on token rotation (Pass 78 Finding 1)", async () => {
    // 1. Grant narrowed to Editor-only while baseline read is paused -> no DELETE is sent.
    let adminAllowed = true;
    let deleteCalls = 0;
    let releaseVersions!: () => void;
    let markVersionsStarted!: () => void;
    const versionsStartedP = new Promise<void>((r) => {
      markVersionsStarted = r;
    });
    const versionsGate = new Promise<void>((r) => {
      releaseVersions = r;
    });
    const h1 = createHarness({
      workerId: WORKER_ID,
      getAdminToken: async () => {
        if (!adminAllowed) throw new CloudflareAuthUnavailableError("Workers Admin permission required");
        return "admin-tok-1";
      },
    });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      onGetVersions: async () => {
        markVersionsStarted();
        await versionsGate;
        return cfOk({ items: [{ id: V1_UUID, number: 1 }] });
      },
      onDeleteScript: () => {
        deleteCalls += 1;
        return cfOk(null);
      },
    });
    const delId1 = await h1.bound.submit(h1.queue, "deleteScript", { baseline: { latestVersionId: V1_UUID } }, FENCE);
    const applyP1 = h1.applyWithCleanup(delId1);
    await versionsStartedP;
    adminAllowed = false;
    releaseVersions();
    await expect(applyP1).rejects.toThrow(/Workers Admin permission required/);
    expect(deleteCalls).toBe(0);

    // 2. Token rotates while baseline read is paused -> restarts guarded attempt and sends DELETE only with rotated token.
    let currentTok = "admin-tok-old";
    const seenDeleteAuth: Array<string | null> = [];
    let getVersionsCalls = 0;
    let markRotStarted!: () => void;
    const rotStartedP = new Promise<void>((r) => {
      markRotStarted = r;
    });
    let releaseRot!: () => void;
    const rotGate = new Promise<void>((r) => {
      releaseRot = r;
    });
    const h2 = createHarness({
      workerId: WORKER_ID,
      getAdminToken: async () => currentTok,
    });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      versionDetails: { latest: { id: V1_UUID, number: 1 } },
      onGetVersions: async () => {
        getVersionsCalls += 1;
        if (getVersionsCalls === 1) {
          markRotStarted();
          await rotGate;
        }
        return cfOk({ items: [{ id: V1_UUID, number: 1 }] });
      },
      onDeleteScript: (ctx) => {
        seenDeleteAuth.push(ctx.req.headers.get("authorization"));
        return cfOk(null);
      },
    });
    const delId2 = await h2.bound.submit(h2.queue, "deleteScript", { baseline: { latestVersionId: V1_UUID } }, FENCE);
    const applyP2 = h2.applyWithCleanup(delId2);
    await rotStartedP;
    currentTok = "admin-tok-rotated";
    releaseRot();
    await applyP2;
    expect(seenDeleteAuth).toEqual(["Bearer admin-tok-rotated"]);
    expect(getVersionsCalls).toBe(2);
  });

  it("rechecks Admin grant before markDispatched() and releases/reacquires mutation lock on restart (Pass 79 Finding 1)", async () => {
    // 1. Grant narrows before dispatch: markDispatched() is never called, lock exits cleanly, and DELETE is never sent.
    let getAdminCalls1 = 0;
    let markDispatchedCalls1 = 0;
    let deleteCalls = 0;
    let lockAcquires = 0;
    let lockReleases = 0;
    const h1 = createHarness({
      workerId: WORKER_ID,
      getAdminToken: async () => {
        getAdminCalls1 += 1;
        if (getAdminCalls1 >= 2) throw new CloudflareAuthUnavailableError("Workers Admin permission required");
        return "admin-tok-before-renew";
      },
      withExclusiveWorkerMutationLock: async (fn) => {
        lockAcquires += 1;
        try {
          return await fn(async () => {
            markDispatchedCalls1 += 1;
          });
        } finally {
          lockReleases += 1;
        }
      },
    });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      onDeleteScript: () => {
        deleteCalls += 1;
        return cfOk(null);
      },
    });
    const delId1 = await h1.bound.submit(h1.queue, "deleteScript", { baseline: { latestVersionId: V1_UUID } }, FENCE);
    await expect(h1.applyWithCleanup(delId1)).rejects.toThrow(/Workers Admin permission required/);
    expect(markDispatchedCalls1).toBe(0);
    expect(deleteCalls).toBe(0);
    expect(lockAcquires).toBe(1);
    expect(lockReleases).toBe(1);

    // 2. Token rotates before dispatch: first attempt restarts BEFORE markDispatched(), second attempt marks dispatched and dispatches DELETE with rotated token.
    let getAdminCalls2 = 0;
    let markDispatchedCalls2 = 0;
    let currentTok = "admin-tok-before-renew";
    let lockAcquires2 = 0;
    let lockReleases2 = 0;
    const seenDeleteAuth: Array<string | null> = [];
    const h2 = createHarness({
      workerId: WORKER_ID,
      getAdminToken: async () => {
        getAdminCalls2 += 1;
        if (getAdminCalls2 >= 2) currentTok = "admin-tok-after-renew";
        return currentTok;
      },
      withExclusiveWorkerMutationLock: async (fn) => {
        lockAcquires2 += 1;
        try {
          return await fn(async () => {
            markDispatchedCalls2 += 1;
          });
        } finally {
          lockReleases2 += 1;
        }
      },
    });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      onDeleteScript: (ctx) => {
        seenDeleteAuth.push(ctx.req.headers.get("authorization"));
        return cfOk(null);
      },
    });
    const delId2 = await h2.bound.submit(h2.queue, "deleteScript", { baseline: { latestVersionId: V1_UUID } }, FENCE);
    await h2.applyWithCleanup(delId2);
    expect(markDispatchedCalls2).toBe(1);
    expect(seenDeleteAuth).toEqual([`Bearer ${currentTok}`]);
    expect(currentTok).toBe("admin-tok-after-renew");
    expect(lockAcquires2).toBe(2);
    expect(lockReleases2).toBe(2);
  });

  it("uses atomic getAdminGrant without a separate getAuthority RPC and restarts on atomic token or authority change (Pass 80 Finding 1)", async () => {
    let authorityCalls = 0;
    let grantCalls = 0;
    let markDispatchedCalls = 0;
    const seenAuth: Array<string | null> = [];
    const h = createHarness({
      workerId: WORKER_ID,
      getAuthority: async () => {
        authorityCalls += 1;
        return AUTHORITY;
      },
      getAdminGrant: async () => {
        grantCalls += 1;
        return { token: grantCalls === 1 ? "atomic-tok-1" : "atomic-tok-2", authority: AUTHORITY };
      },
      withExclusiveWorkerMutationLock: async (fn) =>
        fn(async () => {
          markDispatchedCalls += 1;
        }),
    });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      onDeleteScript: (ctx) => {
        seenAuth.push(ctx.req.headers.get("authorization"));
        return cfOk(null);
      },
    });
    const delId = await h.bound.submit(h.queue, "deleteScript", { baseline: { latestVersionId: V1_UUID } }, FENCE);
    await h.applyWithCleanup(delId);
    expect(authorityCalls).toBe(0);
    expect(grantCalls).toBe(5);
    expect(markDispatchedCalls).toBe(1);
    expect(seenAuth).toEqual(["Bearer atomic-tok-2"]);
  });

  it("rechecks live OAuth grant after markDispatched() so a reconnect during lease arming cannot send a stale Admin token", async () => {
    // 1. Grant narrows to Editor-only during await markDispatched() -> rejects, cleans up lock, 0 DELETEs sent
    let narrowed = false;
    let lockReleasesA = 0;
    let deleteCallsA = 0;
    const hA = createHarness({
      workerId: WORKER_ID,
      getAdminGrant: async () => {
        if (narrowed) throw new CloudflareAuthUnavailableError("Cloudflare connection lacks Workers Admin permission");
        return { token: "admin-tok-before-narrow", authority: AUTHORITY };
      },
      withExclusiveWorkerMutationLock: async (fn) => {
        try {
          return await fn(async () => {
            narrowed = true;
          });
        } finally {
          lockReleasesA += 1;
        }
      },
    });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      onDeleteScript: () => {
        deleteCallsA += 1;
        return cfOk(null);
      },
    });
    const idA = await hA.bound.submit(hA.queue, "deleteScript", { baseline: { latestVersionId: V1_UUID } }, FENCE);
    await expect(hA.applyWithCleanup(idA)).rejects.toBeInstanceOf(CloudflareAuthUnavailableError);
    expect(deleteCallsA).toBe(0);
    expect(lockReleasesA).toBe(1);

    // 2. Authority shifts during await markDispatched() -> terminal ActionApplyError, 0 DELETEs sent
    let authorityShifted = false;
    let deleteCallsB = 0;
    const hB = createHarness({
      workerId: WORKER_ID,
      getAdminGrant: async () => ({
        token: authorityShifted ? "admin-tok-other-auth" : "admin-tok-original-auth",
        authority: authorityShifted ? `user:cf-user-other:account:${ACCOUNT_ID}` : AUTHORITY,
      }),
      withExclusiveWorkerMutationLock: async (fn) =>
        fn(async () => {
          authorityShifted = true;
        }),
    });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      onDeleteScript: () => {
        deleteCallsB += 1;
        return cfOk(null);
      },
    });
    const idB = await hB.bound.submit(hB.queue, "deleteScript", { baseline: { latestVersionId: V1_UUID } }, FENCE);
    await expect(hB.applyWithCleanup(idB)).rejects.toThrow(/approved under a different connection authority/i);
    expect(deleteCallsB).toBe(0);

    // 3. Token rotates during await markDispatched() -> restarts with fresh lock and dispatches with rotated token
    let currentTok = "admin-tok-v1";
    let lockAcquiresC = 0;
    let lockReleasesC = 0;
    const seenAuthC: Array<string | null> = [];
    const hC = createHarness({
      workerId: WORKER_ID,
      getAdminGrant: async () => ({ token: currentTok, authority: AUTHORITY }),
      withExclusiveWorkerMutationLock: async (fn) => {
        lockAcquiresC += 1;
        try {
          return await fn(async () => {
            if (lockAcquiresC === 1) currentTok = "admin-tok-v2";
          });
        } finally {
          lockReleasesC += 1;
        }
      },
    });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      onDeleteScript: (ctx) => {
        seenAuthC.push(ctx.req.headers.get("authorization"));
        return cfOk(null);
      },
    });
    const idC = await hC.bound.submit(hC.queue, "deleteScript", { baseline: { latestVersionId: V1_UUID } }, FENCE);
    await hC.applyWithCleanup(idC);
    expect(lockAcquiresC).toBe(2);
    expect(lockReleasesC).toBe(2);
    expect(seenAuthC).toEqual(["Bearer admin-tok-v2"]);
  });

  it("enforces approved authority fence through preflight recheck and 401 refresh without dispatching under changed authority (Pass 100 Finding 1)", async () => {
    // 1. Authority shifts during preflight before dispatch -> terminal ActionApplyError, 0 markDispatched(), 0 DELETEs
    let preflightGrantCalls = 0;
    let markDispatchedCallsA = 0;
    let deleteCallsA = 0;
    const hA = createHarness({
      workerId: WORKER_ID,
      getAdminGrant: async () => {
        preflightGrantCalls += 1;
        return preflightGrantCalls === 1
          ? { token: "tok-initial", authority: AUTHORITY }
          : { token: "tok-reconnected", authority: `user:cf-user-other:account:${ACCOUNT_ID}` };
      },
      withExclusiveWorkerMutationLock: async (fn) =>
        fn(async () => {
          markDispatchedCallsA += 1;
        }),
    });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      onDeleteScript: () => {
        deleteCallsA += 1;
        return cfOk(null);
      },
    });
    const idA = await hA.bound.submit(hA.queue, "deleteScript", { baseline: { latestVersionId: V1_UUID } }, FENCE);
    await expect(hA.applyWithCleanup(idA)).rejects.toThrow(/approved under a different connection authority/i);
    expect(markDispatchedCallsA).toBe(0);
    expect(deleteCallsA).toBe(0);
    expect(hA.journal.get(idA)?.state).toBe("failed");

    // 2. Authority shifts on 401 refresh -> terminal ActionApplyError, NO retry DELETE under new authority
    let deleteCallsB = 0;
    const hB = createHarness({
      workerId: WORKER_ID,
      getAdminGrant: async (opts) =>
        opts?.forceRefresh
          ? { token: "tok-refreshed-other", authority: `user:cf-user-other:account:${ACCOUNT_ID}` }
          : { token: "tok-stale", authority: AUTHORITY },
    });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      onDeleteScript: () => {
        deleteCallsB += 1;
        return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 401 });
      },
    });
    const idB = await hB.bound.submit(hB.queue, "deleteScript", { baseline: { latestVersionId: V1_UUID } }, FENCE);
    await expect(hB.applyWithCleanup(idB)).rejects.toThrow(/approved under a different connection authority/i);
    expect(deleteCallsB).toBe(1);
    expect(hB.journal.get(idB)?.state).toBe("failed");

    // 3. Pending-creation receipt fence resolution keeps approved authority matched via resolveApprovedAuthority
    let deleteCallsC = 0;
    const creationFence = "pending-creation:nonce-100";
    const hC = createHarness({
      workerId: WORKER_ID,
      getAdminGrant: async () => ({ token: "tok-created", authority: AUTHORITY }),
      resolveApprovedAuthority: (fence) => (fence === creationFence ? AUTHORITY : fence),
    });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      onDeleteScript: () => {
        deleteCallsC += 1;
        return cfOk(null);
      },
    });
    const idC = await hC.bound.submit(hC.queue, "deleteScript", { baseline: { latestVersionId: V1_UUID } }, { fence: { generation: creationFence } });
    await hC.applyWithCleanup(idC, creationFence);
    expect(deleteCallsC).toBe(1);
  });

  it("retries failed mutation lease release within lease window and logs exhausted failure (Pass 82 Finding 2)", async () => {
    const errorCalls: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const loggerSpy = vi.spyOn(obsContext, "createLogger").mockReturnValue({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: (message: string, fields?: Record<string, unknown>) => {
        errorCalls.push({ message, fields });
      },
    } as unknown as ReturnType<typeof obsContext.createLogger>);
    try {
      let releaseAttempts = 0;
      let failReleaseCount = 1;
      const mockExports = {
        UserAccount: {
          idFromName: (name: string) => name,
          get: () => ({
            acquireWorkerMutationLease: async () => ({ ok: true as const, leaseId: "lease-p82" }),
            renewWorkerMutationLease: async () => true,
            fenceWorkerMutationUnknownOutcome: async () => true,
            releaseWorkerMutationLease: async () => {
              releaseAttempts += 1;
              if (releaseAttempts <= failReleaseCount) throw new Error(`transient release fail #${releaseAttempts}`);
            },
          }),
        },
      } as unknown as Cloudflare.Exports;
      const okRes = await withWorkerMutationLock(
        mockExports,
        ACCOUNT_ID,
        WORKER_ID,
        async (markDispatched) => {
          await markDispatched();
          return "confirmed-write";
        },
        { ttlMs: 400, ownerKey: "u1", actionLabel: "uploadVersion" },
      );
      expect(okRes).toBe("confirmed-write");
      expect(releaseAttempts).toBe(2);
      expect(errorCalls).toEqual([]);

      releaseAttempts = 0;
      failReleaseCount = 10;
      const exhaustedRes = await withWorkerMutationLock(
        mockExports,
        ACCOUNT_ID,
        WORKER_ID,
        async (markDispatched) => {
          await markDispatched();
          return "confirmed-write-exhausted";
        },
        { ttlMs: 400, ownerKey: "u1", actionLabel: "uploadVersion" },
      );
      expect(exhaustedRes).toBe("confirmed-write-exhausted");
      expect(releaseAttempts).toBe(4);
      expect(errorCalls).toHaveLength(1);
      expect(errorCalls[0]?.fields?.["event"]).toBe("worker_mutation_lease_release_failed");
    } finally {
      loggerSpy.mockRestore();
    }
  });

  it("enforces UPLOAD_MULTIPART_SPEC.maxDescriptionBytes on upload approval cards (Pass 82 Finding 3)", async () => {
    const h = createHarness({ workerId: WORKER_ID });
    const modules: StoredWorkerModule[] = [];
    for (let i = 0; i < 100; i++) {
      const filename = `modules/subpath-${String(i).padStart(3, "0")}-${"segment".repeat(8)}.js`;
      const preview = `export const mod${i} = "${"x".repeat(120)}";`;
      const file = await h.host.files.capture(new TextEncoder().encode(preview));
      modules.push({
        filename,
        contentType: "application/javascript+module",
        file,
        preview,
      });
    }
    const desc = await WORKER_ACTION_DEFINITIONS.uploadVersion.describe(
      {
        mainModule: modules[0]!.filename,
        modules,
        totalBytes: modules.length * 160,
        keepBindings: true,
        autoApproved: true,
        baseline: { latestVersionId: V1_UUID, latestVersionStatus: "version" },
      },
      h.host,
    );
    const serializedBytes = new TextEncoder().encode(JSON.stringify(desc)).byteLength;
    expect(UPLOAD_MULTIPART_SPEC.maxDescriptionBytes).toBe(24_576);
    expect(serializedBytes).toBeLessThan(UPLOAD_MULTIPART_SPEC.maxDescriptionBytes + 2_048);
    expect(desc.descriptionIsComplete).toBeUndefined();
    expect(desc.description).toMatch(/description limit reached/i);
  });

  it("omits descriptionIsComplete on upload approval cards when plain_text or json binding values are withheld (Pass 130 Finding 1)", async () => {
    const h = createHarness({ workerId: WORKER_ID });
    const preview = "export default { fetch() { return new Response('ok'); } };";
    const file = await h.host.files.capture(new TextEncoder().encode(preview));
    const base = {
      mainModule: "index.js",
      modules: [{ filename: "index.js", contentType: "application/javascript+module" as const, file, preview }],
      totalBytes: preview.length,
      keepBindings: true,
      autoApproved: false,
      baseline: { latestVersionId: V1_UUID, latestVersionStatus: "version" as const },
    };
    const plainTextDesc = await WORKER_ACTION_DEFINITIONS.uploadVersionConfig.describe({
      ...base,
      bindings: [{ name: "ENV", type: "plain_text", text: "prod" }],
    }, h.host);
    expect(plainTextDesc.descriptionIsComplete).toBeUndefined();
    expect(Object.hasOwn(plainTextDesc, "descriptionIsComplete")).toBe(false);

    const jsonDesc = await WORKER_ACTION_DEFINITIONS.uploadVersionConfig.describe({
      ...base,
      bindings: [{ name: "CFG", type: "json", json: { enabled: true } }],
    }, h.host);
    expect(jsonDesc.descriptionIsComplete).toBeUndefined();
    expect(Object.hasOwn(jsonDesc, "descriptionIsComplete")).toBe(false);

    const metadataOnlyDesc = await WORKER_ACTION_DEFINITIONS.uploadVersionConfig.describe({
      ...base,
      bindings: [{ name: "META", type: "version_metadata" }, { name: "ASSETS", type: "assets" }],
    }, h.host);
    expect(metadataOnlyDesc.descriptionIsComplete).toBe(true);

    const noBindingsDesc = await WORKER_ACTION_DEFINITIONS.uploadVersion.describe({
      ...base,
      autoApproved: true,
    }, h.host);
    expect(noBindingsDesc.descriptionIsComplete).toBe(true);
  });

  it("validates removeBindings and emits selective inherit bindings without keep_bindings (Pass 83 Finding 2)", async () => {
    const base = { mainModule: "index.js", modules: [{ filename: "index.js", content: "export default {};" }] };
    expect(() => validateUploadVersionInput({ ...base, removeBindings: "OLD" as unknown as string[] }, SCRIPT_NAME)).toThrow(/array of non-empty binding names/i);
    expect(() => validateUploadVersionInput({ ...base, removeBindings: [""] }, SCRIPT_NAME)).toThrow(/array of non-empty binding names/i);
    expect(() => validateUploadVersionInput({ ...base, removeBindings: ["OLD", "OLD"] }, SCRIPT_NAME)).toThrow(/duplicate.*OLD/i);
    expect(() => validateUploadVersionInput({ ...base, keepBindings: false, removeBindings: ["OLD"] }, SCRIPT_NAME)).toThrow(/cannot be combined with keepBindings: false/i);
    expect(() => validateUploadVersionInput({ ...base, keepBindings: null as unknown as boolean }, SCRIPT_NAME)).toThrow(/keepBindings must be a boolean/i);
    expect(() => validateUploadVersionInput({ ...base, keepBindings: "" as unknown as boolean }, SCRIPT_NAME)).toThrow(/keepBindings must be a boolean/i);
    expect(() => validateUploadVersionInput({ ...base, keepBindings: 0 as unknown as boolean }, SCRIPT_NAME)).toThrow(/keepBindings must be a boolean/i);
    expect(() => validateUploadVersionInput({ ...base, keepBindings: "false" as unknown as boolean }, SCRIPT_NAME)).toThrow(/keepBindings must be a boolean/i);
    expect(validateUploadVersionInput({ ...base, keepBindings: undefined }, SCRIPT_NAME).keepBindings).toBe(true);
    expect(validateUploadVersionInput({ ...base, keepBindings: true }, SCRIPT_NAME).keepBindings).toBe(true);
    expect(validateUploadVersionInput({ ...base, keepBindings: false }, SCRIPT_NAME).keepBindings).toBe(false);
    expect(() => validateUploadVersionInput({ ...base, bindings: [{ name: "OLD", type: "plain_text", text: "1" }], removeBindings: ["OLD"] }, SCRIPT_NAME)).toThrow(/cannot appear in both bindings and removeBindings/i);

    const validated = validateUploadVersionInput({ ...base, bindings: [{ name: "NEW_VAR", type: "plain_text", text: "hi" }], removeBindings: ["OLD_VAR"] }, SCRIPT_NAME);
    expect(validated.keepBindings).toBe(true);
    expect(validated.removeBindings).toEqual(["OLD_VAR"]);

    const meta = buildWorkerUploadMetadata({
      mainModule: "index.js",
      bindings: [{ name: "NEW_VAR", type: "plain_text", text: "hi" }],
      keepBindings: true,
      keepAssets: true,
      removeBindings: ["OLD_VAR"],
      inheritedBindings: [{ name: "ASSETS", type: "assets" }, { name: "KEEP_KV", type: "kv_namespace" }, { name: "API_KEY", type: "secret_text" }],
    });
    expect(meta.keep_bindings).toBeUndefined();
    expect(meta.keep_assets).toBe(true);
    expect(meta.bindings).toEqual([
      { name: "NEW_VAR", type: "plain_text", text: "hi" },
      { name: "ASSETS", type: "assets" },
      { name: "KEEP_KV", type: "inherit" },
      { name: "API_KEY", type: "inherit" },
    ]);

    const h = createHarness({ workerId: WORKER_ID });
    const file = await h.host.files.capture(new TextEncoder().encode("export default {};"));
    const desc = await WORKER_ACTION_DEFINITIONS.uploadVersion.describe({
      mainModule: "index.js",
      modules: [{ filename: "index.js", contentType: "application/javascript+module", file }],
      totalBytes: 18,
      keepBindings: true,
      removeBindings: ["OLD_VAR"],
      autoApproved: false,
      baseline: { latestVersionId: V1_UUID, latestVersionStatus: "version" },
    }, h.host);
    const fieldsJson = JSON.stringify(desc.fields);
    expect(fieldsJson).toContain("selective (all except removed)");
    expect(fieldsJson).toContain("OLD_VAR");
  });

  it("fails closed on deleteScript apply when /deployments returns 404 for a non-empty Worker, while allowing confirmed empty /deployments or 0-version Worker (Pass 83 Finding 1)", async () => {
    let deleteCalls = 0;
    const hNonEmpty = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      onGetDeployments: () => cfNotFound("legacy deployments missing"),
      onDeleteScript: () => { deleteCalls += 1; return cfOk(null); },
    });
    const delNonEmpty = await hNonEmpty.bound.submit(hNonEmpty.queue, "deleteScript", {
      baseline: { latestVersionId: V1_UUID, latestVersionStatus: "version", activeDeploymentId: null, activeDeploymentStatus: "verified" },
    }, FENCE);
    await expect(hNonEmpty.applyWithCleanup(delNonEmpty)).rejects.toThrow(/active deployment could not be verified/i);
    expect(deleteCalls).toBe(0);

    const hEmptyWorker = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [],
      onGetDeployments: () => cfNotFound("no deployments for 0-version worker"),
      onDeleteScript: () => { deleteCalls += 1; return cfOk(null); },

    });
    const delEmpty = await hEmptyWorker.bound.submit(hEmptyWorker.queue, "deleteScript", {
      baseline: { latestVersionId: null, latestVersionStatus: "empty", activeDeploymentId: null, activeDeploymentStatus: "verified" },
    }, FENCE);
    await hEmptyWorker.applyWithCleanup(delEmpty);
    expect(deleteCalls).toBe(1);
  });

  it("warns approvers when keep_assets or static-asset _headers/_redirects modules are in an upload card (Pass 89 Finding 1)", async () => {
    const h = createHarness({ workerId: WORKER_ID });
    const jsFile = await h.host.files.capture(new TextEncoder().encode("export default {};"));
    const headersFile = await h.host.files.capture(new TextEncoder().encode("/*\n  X-Frame-Options: DENY\n"));
    const basePayload = {
      mainModule: "index.js",
      totalBytes: 18,
      keepBindings: true,
      autoApproved: false,
      baseline: { latestVersionId: V1_UUID, latestVersionStatus: "version" as const },
    };

    const keepAssetsDesc = await WORKER_ACTION_DEFINITIONS.uploadVersionConfig.describe({
      ...basePayload,
      keepAssets: true,
      modules: [{ filename: "index.js", contentType: "application/javascript+module", file: jsFile }],
    }, h.host);
    const keepAssetsJson = JSON.stringify(keepAssetsDesc.fields);
    expect(keepAssetsJson).toContain("Static assets");
    expect(keepAssetsJson).toMatch(/keep_assets preserves the asset bundle and assets\.config only; existing _headers\/_redirects modules are not preserved/i);
    expect(keepAssetsJson).toMatch(/existing static-asset _headers\/_redirects modules will be dropped unless re-uploaded/i);

    const ruleModuleDesc = await WORKER_ACTION_DEFINITIONS.uploadVersionConfig.describe({
      ...basePayload,
      modules: [
        { filename: "index.js", contentType: "application/javascript+module", file: jsFile },
        { filename: "_headers", contentType: "text/plain", file: headersFile },
      ],
    }, h.host);
    const ruleModuleJson = JSON.stringify(ruleModuleDesc.fields);
    expect(ruleModuleJson).toContain("Static assets");
    expect(ruleModuleJson).toContain("Uploads static-asset rule module(s): _headers");
    expect(ruleModuleJson).toContain("uploads static-asset rule module(s) (_headers)");

    const nestedNotRuleDesc = await WORKER_ACTION_DEFINITIONS.uploadVersionConfig.describe({
      ...basePayload,
      keepAssets: true,
      modules: [
        { filename: "index.js", contentType: "application/javascript+module", file: jsFile },
        { filename: "assets/_headers", contentType: "text/plain", file: headersFile },
      ],
    }, h.host);
    const nestedNotRuleJson = JSON.stringify(nestedNotRuleDesc.fields);
    expect(nestedNotRuleJson).not.toContain("Uploads static-asset rule module(s)");
    expect(nestedNotRuleJson).toContain("existing _headers/_redirects modules are not preserved");

    const plainDesc = await WORKER_ACTION_DEFINITIONS.uploadVersion.describe({
      ...basePayload,
      modules: [{ filename: "index.js", contentType: "application/javascript+module", file: jsFile }],
    }, h.host);
    const plainJson = JSON.stringify(plainDesc.fields);
    expect(plainJson).not.toContain("Static assets");
    expect(plainJson).not.toMatch(/_headers|_redirects/);
  });

  it("rejects rollbackDeployment when target version has never been deployed or deployment history cannot be verified (Pass 89 Finding 2)", async () => {
    let postDeployCalls = 0;
    const hNeverDeployed = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V2_UUID, number: 2 }, { id: V1_UUID, number: 1 }],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1, bindings: [] },
        [V2_UUID]: { id: V2_UUID, number: 2, bindings: [] },
      },
      deployments: [{ id: "dep-1", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
      onPostDeployments: () => { postDeployCalls += 1; return cfOk({ id: "dep-2" }); },
    });
    const neverAction = await hNeverDeployed.bound.submit(hNeverDeployed.queue, "rollbackDeployment", {
      versionId: V2_UUID,
      baseline: { activeDeploymentId: "dep-1", activeDeploymentStatus: "verified" },
    }, FENCE);
    await expect(hNeverDeployed.applyWithCleanup(neverAction)).rejects.toThrow(/has not been deployed/i);
    expect(postDeployCalls).toBe(0);

    const hMissingHistory = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1 }],
      versionDetails: { [V1_UUID]: { id: V1_UUID, number: 1, bindings: [] } },
      onGetDeployments: () => cfNotFound("deployments unavailable"),
      onPostDeployments: () => { postDeployCalls += 1; return cfOk({ id: "dep-2" }); },
    });
    const missingAction = await hMissingHistory.bound.submit(hMissingHistory.queue, "rollbackDeployment", {
      versionId: V1_UUID,
      baseline: { activeDeploymentId: null, activeDeploymentStatus: "verified" },
    }, FENCE);
    await expect(hMissingHistory.applyWithCleanup(missingAction)).rejects.toThrow(/deployment history could not be verified/i);
    expect(postDeployCalls).toBe(0);
  });

  it("alignDeploymentVersionOrder preserves active two-version canary order when targets are unchanged", () => {
    expect(
      alignDeploymentVersionOrder(
        [{ version_id: V2_UUID, percentage: 20 }, { version_id: V1_UUID, percentage: 80 }],
        (v) => v.version_id,
        [V1_UUID, V2_UUID],
      ),
    ).toEqual([
      { version_id: V1_UUID, percentage: 80 },
      { version_id: V2_UUID, percentage: 20 },
    ]);
    // Different target set keeps caller order.
    const V3_UUID = "00000003-0003-4000-8000-000000000003";
    expect(
      alignDeploymentVersionOrder(
        [{ version_id: V2_UUID, percentage: 50 }, { version_id: V3_UUID, percentage: 50 }],
        (v) => v.version_id,
        [V1_UUID, V2_UUID],
      ),
    ).toEqual([
      { version_id: V2_UUID, percentage: 50 },
      { version_id: V3_UUID, percentage: 50 },
    ]);
    // Single-version promotion keeps caller order.
    expect(
      alignDeploymentVersionOrder(
        [{ version_id: V2_UUID, percentage: 100 }],
        (v) => v.version_id,
        [V1_UUID, V2_UUID],
      ),
    ).toEqual([{ version_id: V2_UUID, percentage: 100 }]);
  });

  it("omits bindings_inherit=strict and keep_bindings on verified first upload while preserving both on existing versions (Pass 107 Finding 2)", async () => {
    // 1. Verified empty baseline (latestVersionStatus === "empty", keepBindings: true) -> omit both query param and metadata key
    const hEmpty = createHarness({ workerId: WORKER_ID });
    let emptyQuery: string | null = "unset";
    let emptyMeta: Record<string, unknown> | undefined;
    stubSingleWorker({
      workerId: WORKER_ID,
      subdomain: { enabled: false, previews_enabled: false },
      versions: [],
      onPostVersions: async (ctx, isModern) => {
        if (isModern) return cfOk({ id: V1_UUID, number: 1 });
        emptyQuery = ctx.url.searchParams.get("bindings_inherit");
        emptyMeta = (await readMockVersionUpload(ctx)).metadata;
        return cfOk({ id: V1_UUID, number: 1 });
      },
    });
    const upEmpty = await captureUploadPayload(hEmpty.files);
    const idEmpty = await hEmpty.bound.submit(
      hEmpty.queue,
      "uploadVersion",
      {
        ...upEmpty,
        isZeroVersion: true,
        keepBindings: true,
        compatibilityDate: DEFAULT_WORKER_COMPATIBILITY_DATE,
        autoApproved: false,
        baseline: { latestVersionId: null, latestVersionStatus: "empty", subdomainEnabled: false, previewsEnabled: false },
      },
      FENCE,
    );
    await hEmpty.applyWithCleanup(idEmpty);
    expect(emptyQuery).toBeNull();
    expect(emptyMeta).toBeDefined();
    expect("keep_bindings" in (emptyMeta ?? {})).toBe(false);

    // 2. Existing version baseline (latestVersionStatus === "version", keepBindings: true) -> still sends both
    const hExisting = createHarness({ workerId: WORKER_ID });
    let existingQuery: string | null = "unset";
    let existingMeta: Record<string, unknown> | undefined;
    stubSingleWorker({
      workerId: WORKER_ID,
      subdomain: { enabled: false, previews_enabled: false },
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-01T00:00:00Z" }],
      onPostVersions: async (ctx, isModern) => {
        if (isModern) return cfOk({ id: V2_UUID, number: 2 });
        existingQuery = ctx.url.searchParams.get("bindings_inherit");
        existingMeta = (await readMockVersionUpload(ctx)).metadata;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const upExisting = await captureUploadPayload(hExisting.files);
    const idExisting = await hExisting.bound.submit(
      hExisting.queue,
      "uploadVersion",
      {
        ...upExisting,
        isZeroVersion: false,
        keepBindings: true,
        compatibilityDate: DEFAULT_WORKER_COMPATIBILITY_DATE,
        autoApproved: true,
        baseline: { latestVersionId: V1_UUID, latestVersionStatus: "version", subdomainEnabled: false, previewsEnabled: false },
      },
      FENCE,
    );
    await hExisting.applyWithCleanup(idExisting);
    expect(existingQuery).toBe("strict");
    expect(existingMeta?.["keep_bindings"]).toEqual(["secret_text", "secret_key", "plain_text", "json"]);
  });

  it("treats pinned deployed_on: null as verified empty deployment when /deployments 404s, while missing or non-null deployed_on fails closed", async () => {
    // 1. Pinned Worker has deployed_on: null + 1 uploaded version + /deployments 404 -> verified null deployment -> deployVersion succeeds
    const hNull = createHarness({ workerId: WORKER_ID });
    let deployCalls = 0;
    stubSingleWorker({
      workerId: WORKER_ID,
      workerExtra: { deployed_on: null },
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-01T00:00:00Z" }],
      versionDetails: { [V1_UUID]: { id: V1_UUID, number: 1, bindings: [] } },
      onGetDeployments: () => cfNotFound("legacy deployments missing"),
      onPostDeployments: () => {
        deployCalls += 1;
        return cfOk({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", created_on: "2026-01-01T00:01:00Z", versions: [{ version_id: V1_UUID, percentage: 100 }] });
      },
    });
    const baseNull = await captureLiveBaseline(requireBoundHost(hNull.host), { includeActiveDeployment: true });
    expect(baseNull).toEqual({ activeDeploymentId: null, activeDeploymentStatus: "verified" });
    const depId = await hNull.bound.submit(
      hNull.queue,
      "deployVersion",
      { versions: [{ versionId: V1_UUID, percentage: 100 }], baseline: baseNull },
      FENCE,
    );
    await hNull.applyWithCleanup(depId);
    expect(deployCalls).toBe(1);

    // 2. Pinned Worker omits deployed_on + 1 uploaded version + /deployments 404 -> unknown -> deployVersion fails closed
    const hOmitted = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-01T00:00:00Z" }],
      onGetDeployments: () => cfNotFound("legacy deployments missing"),
    });
    const baseOmitted = await captureLiveBaseline(requireBoundHost(hOmitted.host), { includeActiveDeployment: true });
    expect(baseOmitted).toEqual({ activeDeploymentId: null, activeDeploymentStatus: "unknown" });

    // 3. Pinned Worker has non-null deployed_on timestamp + /deployments 404 -> unknown -> fails closed
    const hNonNull = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      workerExtra: { deployed_on: "2026-01-01T00:05:00Z" },
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-01T00:00:00Z" }],
      onGetDeployments: () => cfNotFound("legacy deployments missing"),
    });
    const baseNonNull = await captureLiveBaseline(requireBoundHost(hNonNull.host), { includeActiveDeployment: true });
    expect(baseNonNull).toEqual({ activeDeploymentId: null, activeDeploymentStatus: "unknown" });
  });

  it("fingerprints redacted /settings and worker-level settings in deleteScript baseline and rejects settings drift at apply", async () => {
    // Verify fingerprintRedactedSettings redacts secret values while preserving non-secret binding targets & script-level fields
    const fpBase = await fingerprintRedactedSettings({
      logpush: false,
      tail_consumers: [{ service: "tail-a" }],
      bindings: [
        { name: "API_SECRET", type: "secret_text", text: "super-secret-value-1" },
        { name: "MY_KV", type: "kv_namespace", namespace_id: "ns-1" },
      ],
    });
    const fpSameSecretRenamedValue = await fingerprintRedactedSettings({
      logpush: false,
      tail_consumers: [{ service: "tail-a" }],
      bindings: [
        { name: "API_SECRET", type: "secret_text", text: "super-secret-value-2" },
        { name: "MY_KV", type: "kv_namespace", namespace_id: "ns-1" },
      ],
    });
    const fpKvChanged = await fingerprintRedactedSettings({
      logpush: false,
      tail_consumers: [{ service: "tail-a" }],
      bindings: [
        { name: "API_SECRET", type: "secret_text", text: "super-secret-value-1" },
        { name: "MY_KV", type: "kv_namespace", namespace_id: "ns-2" },
      ],
    });
    expect(fpSameSecretRenamedValue).toBe(fpBase);
    expect(fpKvChanged).not.toBe(fpBase);

    // 1. Drift on /settings (tail_consumers changed) between stage and apply rejects deleteScript
    const hDrift = createHarness({ workerId: WORKER_ID });
    let settingsObj: Record<string, unknown> = {
      compatibility_date: "2026-01-15",
      tail_consumers: [{ service: "tail-a" }],
      bindings: [{ name: "MY_KV", type: "kv_namespace", namespace_id: "ns-1" }],
    };
    let workerTags: string[] = ["env:dev"];
    let deleteCalls = 0;
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-01T00:00:00Z" }],
      deployments: [{ id: "dep-1", created_on: "2026-01-01T00:00:00Z", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
      onGetWorker: () =>
        cfOk({
          id: WORKER_ID,
          name: SCRIPT_NAME,
          subdomain: { enabled: false, previews_enabled: false },
          tags: workerTags,
        }),
      onGetSettings: () => cfOk(settingsObj),
      onDeleteScript: () => {
        deleteCalls += 1;
        return cfOk(null);
      },
    });
    const base1 = await captureLiveBaseline(requireBoundHost(hDrift.host), {
      includeLatestVersion: true,
      includeActiveDeployment: true,
      includeSubdomain: true,
      includeSettings: true,
    });
    expect(base1.settingsStatus).toBe("verified");
    expect(typeof base1.settingsFingerprint).toBe("string");
    expect(JSON.stringify(base1)).not.toContain("tail-a");
    expect(JSON.stringify(base1)).not.toContain("ns-1");

    const delId1 = await hDrift.bound.submit(hDrift.queue, "deleteScript", { baseline: base1 }, FENCE);
    settingsObj = { ...settingsObj, tail_consumers: [{ service: "tail-b" }] };
    await expect(hDrift.applyWithCleanup(delId1)).rejects.toThrow(/settings changed after approval/);
    expect(deleteCalls).toBe(0);

    // 2. Drift on worker-level tags (not echoed in /settings) also rejects deleteScript
    const delId2 = await hDrift.bound.submit(
      hDrift.queue,
      "deleteScript",
      {
        baseline: await captureLiveBaseline(requireBoundHost(hDrift.host), {
          includeLatestVersion: true,
          includeActiveDeployment: true,
          includeSubdomain: true,
          includeSettings: true,
        }),
      },
      FENCE,
    );
    workerTags = ["env:prod"];
    await expect(hDrift.applyWithCleanup(delId2)).rejects.toThrow(/settings changed after approval/);
    expect(deleteCalls).toBe(0);

    // 3. /settings returning 404 on a non-empty Worker fails closed (settingsStatus: "unknown")
    const hSettings404 = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-01T00:00:00Z" }],
      deployments: [{ id: "dep-1", created_on: "2026-01-01T00:00:00Z", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
      onGetSettings: () => cfNotFound("settings missing"),
    });
    const base404 = await captureLiveBaseline(requireBoundHost(hSettings404.host), {
      includeLatestVersion: true,
      includeActiveDeployment: true,
      includeSubdomain: true,
      includeSettings: true,
    });
    expect(base404.settingsStatus).toBe("unknown");
    const delId404 = await hSettings404.bound.submit(
      hSettings404.queue,
      "deleteScript",
      { baseline: { ...base1 } },
      FENCE,
    );
    await expect(hSettings404.applyWithCleanup(delId404)).rejects.toThrow(/settings could not be verified/);

    // 4. Never-deployed Worker (deployed_on: null) with 1+ uploaded version and /settings 404 verifies via pinned Worker settings and detects tag drift
    let neverDeployedTags = ["env:pre-deploy"];
    let neverDeployedDeletes = 0;
    const hNeverDeployed404 = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [],
      workerExtra: { deployed_on: null, get tags() { return neverDeployedTags; } },
      onGetSettings: () => cfNotFound("legacy settings 404 before first deploy"),
      onDeleteScript: () => { neverDeployedDeletes += 1; return cfOk(null); },
    });
    const baseNeverDeployed = await captureLiveBaseline(requireBoundHost(hNeverDeployed404.host), {
      includeLatestVersion: true,
      includeActiveDeployment: true,
      includeSubdomain: true,
      includeSettings: true,
    });
    expect(baseNeverDeployed.latestVersionStatus).toBe("version");
    expect(baseNeverDeployed.activeDeploymentStatus).toBe("verified");
    expect(baseNeverDeployed.settingsStatus).toBe("verified");
    expect(baseNeverDeployed.settingsFingerprint).toBeTruthy();

    const delIdDriftPreDeploy = await hNeverDeployed404.bound.submit(
      hNeverDeployed404.queue,
      "deleteScript",
      { baseline: baseNeverDeployed },
      FENCE,
    );
    neverDeployedTags = ["env:changed"];
    await expect(hNeverDeployed404.applyWithCleanup(delIdDriftPreDeploy)).rejects.toThrow(/settings changed after approval/i);
    expect(neverDeployedDeletes).toBe(0);

    const baseNeverDeployed2 = await captureLiveBaseline(requireBoundHost(hNeverDeployed404.host), {
      includeLatestVersion: true,
      includeActiveDeployment: true,
      includeSubdomain: true,
      includeSettings: true,
    });
    const delIdPreDeployOk = await hNeverDeployed404.bound.submit(
      hNeverDeployed404.queue,
      "deleteScript",
      { baseline: baseNeverDeployed2 },
      FENCE,
    );
    await hNeverDeployed404.applyWithCleanup(delIdPreDeployOk);
    expect(neverDeployedDeletes).toBe(1);

    // 5. Non-empty Worker with omitted deployed_on and /settings 404 still fails closed
    const hOmittedDeployedOn = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [],
      onGetSettings: () => cfNotFound("settings missing"),
    });
    const baseOmitted = await captureLiveBaseline(requireBoundHost(hOmittedDeployedOn.host), {
      includeLatestVersion: true,
      includeActiveDeployment: true,
      includeSubdomain: true,
      includeSettings: true,
    });
    expect(baseOmitted.settingsStatus).toBe("unknown");
  });

  it("canonicalizes latest version UUIDs and returns unknown for malformed nonempty version IDs", async () => {
    const hMalformedLegacy = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: "not-a-uuid", number: 1, created_on: "2026-01-01T00:00:00Z" }],
    });
    expect(await fetchLatestWorkerVersionState(requireBoundHost(hMalformedLegacy.host))).toEqual({ status: "unknown" });

    const hMalformedModern = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: "still-not-a-uuid", number: 1, created_on: "2026-01-01T00:00:00Z" }],
      onGetVersions: (_ctx, isModern) =>
        isModern
          ? cfOk([{ id: "still-not-a-uuid", number: 1, created_on: "2026-01-01T00:00:00Z" }])
          : cfNotFound("legacy 404"),
    });
    expect(await fetchLatestWorkerVersionState(requireBoundHost(hMalformedModern.host))).toEqual({ status: "unknown" });

    const hUpper = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: ` ${V1_UUID.toUpperCase()} `, number: 1, created_on: "2026-01-01T00:00:00Z" }],
    });
    expect(await fetchLatestWorkerVersionState(requireBoundHost(hUpper.host))).toEqual({
      status: "version",
      versionId: V1_UUID,
      proof: "both",
    });
  });

  it("verifies modern versions/latest against legacy list and fails closed on endpoint disagreement", async () => {
    const hDisagree = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-01T00:00:00Z" }],
      versionDetails: { latest: { id: V2_UUID, number: 2 } },
    });
    expect(await fetchLatestWorkerVersionState(requireBoundHost(hDisagree.host))).toEqual({ status: "unknown" });

    const hModernOnlyLegacyEmpty = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [],
      versionDetails: { latest: { id: V2_UUID, number: 2 } },
    });
    expect(await fetchLatestWorkerVersionState(requireBoundHost(hModernOnlyLegacyEmpty.host))).toEqual({ status: "unknown" });

    const hModernLatestLegacy404 = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [],
      versionDetails: { latest: { id: V2_UUID, number: 2 } },
      onGetVersions: (_ctx, isModern) => (isModern ? undefined : cfNotFound("legacy 404")),
    });
    expect(await fetchLatestWorkerVersionState(requireBoundHost(hModernLatestLegacy404.host))).toEqual({
      status: "version",
      versionId: V2_UUID,
      proof: "modern",
    });

    const hLegacyOnly = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-01T00:00:00Z" }],
      versionDetails: { latest: () => cfNotFound("latest 404") },
      onGetVersions: (_ctx, isModern) => (isModern ? cfNotFound("modern list 404") : undefined),
    });
    expect(await fetchLatestWorkerVersionState(requireBoundHost(hLegacyOnly.host))).toEqual({
      status: "version",
      versionId: V1_UUID,
      proof: "legacy",
    });

    const hLatest404NonEmptyModernList = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-01T00:00:00Z" }],
      versionDetails: { latest: () => cfNotFound("latest 404") },
    });
    expect(await fetchLatestWorkerVersionState(requireBoundHost(hLatest404NonEmptyModernList.host))).toEqual({
      status: "unknown",
    });

    const hConfirmedEmpty = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [],
      versionDetails: { latest: () => cfNotFound("latest 404") },
    });
    expect(await fetchLatestWorkerVersionState(requireBoundHost(hConfirmedEmpty.host))).toEqual({ status: "empty" });

    const hEmptyModernNonEmptyLegacy = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-01T00:00:00Z" }],
      versionDetails: { latest: () => cfNotFound("latest 404") },
      onGetVersions: (_ctx, isModern) => (isModern ? cfOk([]) : undefined),
    });
    expect(await fetchLatestWorkerVersionState(requireBoundHost(hEmptyModernNonEmptyLegacy.host))).toEqual({
      status: "unknown",
    });
  });

  it("enforces fail-closed version pagination, conflicting empty deployments, and read-only subdomain fallback", async () => {
    const cfOkInfo = (result: unknown, result_info: Record<string, unknown>) =>
      Response.json({ success: true, errors: [], messages: [], result, result_info });
    const mkPage = (count: number, offset = 0) =>
      Array.from({ length: count }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(offset + i + 1).padStart(12, "0")}`,
        number: offset + i + 1,
      }));
    const page1 = mkPage(20, 0);

    // 1a. Repeated page (server ignores page param) fails closed instead of treating page 1 as complete
    const hRepeated = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: page1,
      onGetVersions: (_ctx, isModern) =>
        isModern ? undefined : cfOkInfo({ items: page1 }, { total_count: 100, total_pages: 5, per_page: 20 }),
    });
    expect(await fetchUploadVersionWindowImpact(requireBoundHost(hRepeated.host))).toEqual({
      displacedRollbackVersion: "unknown",
      displacedRetentionVersion: "unknown",
    });

    // 1b. Truncated pagination (total_pages/total_count claims more items than returned) fails closed
    const hTruncated = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: page1,
      onGetVersions: (ctx, isModern) => {
        if (isModern) return undefined;
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        return cfOkInfo(
          { items: page === 1 ? page1 : [] },
          { total_count: 100, total_pages: 5, per_page: 20 },
        );
      },
    });
    expect(await fetchUploadVersionWindowImpact(requireBoundHost(hTruncated.host))).toEqual({
      displacedRollbackVersion: "unknown",
      displacedRetentionVersion: "unknown",
    });

    // 1c. fetchFirstRolloutModernVersions fails closed on repeated/short pages and refuses once deployed
    const hModernShort = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      deployments: [],
      workerExtra: { deployed_on: null },
      versions: page1,
      onGetVersions: (ctx, isModern) => {
        if (!isModern) return undefined;
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        return cfOkInfo(page === 1 ? page1 : [], { total_count: 40, total_pages: 2, per_page: 20 });
      },
    });
    expect(await fetchFirstRolloutModernVersions(requireBoundHost(hModernShort.host))).toBeNull();

    // 1c2. Short non-final pages with consistent metadata ([2, 2, 2], per_page: 5, total_pages: 3, total_count: 6)
    //      succeed instead of failing closed on a false minExpectedCount assumption; fetchFirstRolloutModernVersions returns null once deployed and succeeds pre-deploy.
    const sixVersions = mkPage(6, 0);
    const hShortConsistent = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      deployments: [{ id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", created_on: "2026-01-15T00:01:00Z", versions: [{ version_id: sixVersions[0]!.id, percentage: 100 }] }],
      versions: sixVersions,
      onGetVersions: (ctx, isModern) => {
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const pages = [sixVersions.slice(0, 2), sixVersions.slice(2, 4), sixVersions.slice(4, 6)];
        const slice = pages[page - 1] ?? [];
        return cfOkInfo(isModern ? slice : { items: slice }, { total_count: 6, total_pages: 3, per_page: 5 });
      },
    });
    expect((await fetchDeployableLiveVersions(requireBoundHost(hShortConsistent.host)))?.map((v) => v.id)).toEqual(sixVersions.map((v) => v.id));
    expect(await fetchFirstRolloutModernVersions(requireBoundHost(hShortConsistent.host))).toBeNull();
    const hShortPreDeploy = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      deployments: [],
      workerExtra: { deployed_on: null },
      versions: sixVersions,
      onGetVersions: (ctx, isModern) => {
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const pages = [sixVersions.slice(0, 2), sixVersions.slice(2, 4), sixVersions.slice(4, 6)];
        const slice = pages[page - 1] ?? [];
        return cfOkInfo(isModern ? slice : { items: slice }, { total_count: 6, total_pages: 3, per_page: 5 });
      },
    });
    expect((await fetchFirstRolloutModernVersions(requireBoundHost(hShortPreDeploy.host)))?.map((v) => v.id)).toEqual(sixVersions.map((v) => v.id));

    const omittedShortPerPages: number[] = [];
    const hOmittedShort = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: sixVersions,
      onGetVersions: (ctx, isModern) => {
        if (isModern) return undefined;
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        omittedShortPerPages.push(Number(ctx.url.searchParams.get("per_page") ?? "0"));
        const pages = [sixVersions.slice(0, 2), sixVersions.slice(2, 6)];
        return cfOkInfo({ items: pages[page - 1] ?? [] }, { total_count: 6, total_pages: 2 });
      },
    });
    expect((await fetchDeployableLiveVersions(requireBoundHost(hOmittedShort.host)))?.map((v) => v.id)).toEqual(sixVersions.map((v) => v.id));
    expect(omittedShortPerPages).toEqual([100, 100]);

    // 1d. Unpaginated deployable=true (Cloudflare ignores page/per_page and omits result_info for < 100 items)
    //     completes in 1 request, while unfiltered repeated pages without result_info still fail closed.
    for (const count of [1, 99]) {
      const items = mkPage(count, 0);
      let deployableCalls = 0;
      const hUnpaginated = createHarness({ workerId: WORKER_ID });
      stubSingleWorker({
        workerId: WORKER_ID,
        versions: items,
        onGetVersions: (ctx, isModern) => {
          if (isModern) return undefined;
          if (ctx.url.searchParams.get("deployable") === "true") {
            deployableCalls += 1;
            return cfOk({ items });
          }
          return cfOk({ items: page1 });
        },
      });
      const live = await fetchDeployableLiveVersions(requireBoundHost(hUnpaginated.host));
      expect(live?.length).toBe(count);
      expect(deployableCalls).toBe(1);
      // Unfiltered repeating page1 without result_info still fails closed on retention window
      const impact = await fetchUploadVersionWindowImpact(requireBoundHost(hUnpaginated.host));
      expect(impact.displacedRetentionVersion).toBe("unknown");
      expect(impact.displacedRollbackVersion).toBe("unknown");
    }

    // 1e. After body_too_large backoff (per_page 100 -> 50) on deployable=true without result_info,
    //     a server capping pages at 20 (< 50) must NOT short-circuit after page 1: it must paginate
    //     to collect all 55 versions (20 + 20 + 15 + 0), and still fail closed (null) if page 2 repeats page 1.
    const fiftyFive = mkPage(55, 0);
    const backoffDeployableCalls: Array<{ page: number; perPage: number }> = [];
    const hBackoffCapped = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: fiftyFive,
      onGetVersions: (ctx, isModern) => {
        if (isModern) return undefined;
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "100");
        backoffDeployableCalls.push({ page, perPage });
        if (perPage > 50) {
          return new Response("x".repeat(2 * 1024 * 1024), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const start = (page - 1) * 20;
        return cfOk({ items: fiftyFive.slice(start, start + 20) });
      },
    });
    const backoffCollected = await fetchDeployableLiveVersions(requireBoundHost(hBackoffCapped.host));
    expect(backoffCollected?.map((v) => v.id)).toEqual(fiftyFive.map((v) => v.id));
    expect(backoffDeployableCalls).toEqual([
      { page: 1, perPage: 100 },
      { page: 1, perPage: 50 },
      { page: 2, perPage: 50 },
      { page: 3, perPage: 50 },
      { page: 4, perPage: 50 },
    ]);
    const hBackoffRepeated = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: fiftyFive,
      onGetVersions: (ctx, isModern) => {
        if (isModern) return undefined;
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "100");
        if (perPage > 50) {
          return new Response("x".repeat(2 * 1024 * 1024), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        // Server ignores `page` and always returns first 20 items
        return cfOk({ items: fiftyFive.slice(0, 20) });
      },
    });
    expect(await fetchDeployableLiveVersions(requireBoundHost(hBackoffRepeated.host))).toBeNull();

    // 2a. Empty deployments with non-null pinned deployed_on yields activeDeploymentStatus: "unknown"
    const hConflictDeployedOn = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      deployments: [],
      workerExtra: { deployed_on: "2026-01-15T00:00:00Z" },
      versions: [{ id: V1_UUID, number: 1 }],
    });
    const baseConflict1 = await captureLiveBaseline(requireBoundHost(hConflictDeployedOn.host), {
      includeActiveDeployment: true,
      includeSettings: true,
    });
    expect(baseConflict1.activeDeploymentStatus).toBe("unknown");
    expect(baseConflict1.activeDeploymentId).toBeNull();

    // 2b. Empty deployments with total_count > 0 AND pinned deployed_on === null also yields "unknown"
    const hConflictTotalCount = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      workerExtra: { deployed_on: null },
      versions: [{ id: V1_UUID, number: 1 }],
      versionDetails: { [V1_UUID]: { id: V1_UUID, number: 1 } },
      onGetDeployments: () => cfOkInfo({ deployments: [] }, { total_count: 1, total_pages: 1, per_page: 100 }),
    });
    const baseConflict2 = await captureLiveBaseline(requireBoundHost(hConflictTotalCount.host), {
      includeActiveDeployment: true,
      includeSettings: true,
    });
    expect(baseConflict2.activeDeploymentStatus).toBe("unknown");
    expect(baseConflict2.activeDeploymentId).toBeNull();
    // Rollback migration/history check also treats conflicting empty deployments as unverified, not empty
    await expect(
      assertNoTargetVersionMigrations(
        requireBoundHost(hConflictTotalCount.host),
        [{ callerId: V1_UUID, internalId: V1_UUID }],
        "rollbackDeployment",
      ),
    ).rejects.toThrow(/deployment history could not be verified/i);

    // 3. fetchWorkerSubdomainSnapshot: read-only allowUnavailableLegacy falls back on 500/404,
    //    still fails on 401/403, and default (writes) still fails closed on 500.
    const hSubdomain500 = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      workerExtra: { subdomain: { enabled: true, previews_enabled: false } },
      onGetSubdomain: () => cfErr(500, "legacy subdomain deprecated"),
    });
    await expect(fetchWorkerSubdomainSnapshot(requireBoundHost(hSubdomain500.host))).rejects.toThrow(/500|deprecated/i);
    expect(
      await fetchWorkerSubdomainSnapshot(requireBoundHost(hSubdomain500.host), undefined, {
        allowUnavailableLegacy: true,
      }),
    ).toEqual({
      enabled: true,
      previewsEnabled: false,
    });

    const hSubdomain403 = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      workerExtra: { subdomain: { enabled: true, previews_enabled: false } },
      onGetSubdomain: () => cfErr(403, "missing permission", 10000),
    });
    await expect(
      fetchWorkerSubdomainSnapshot(requireBoundHost(hSubdomain403.host), undefined, {
        allowUnavailableLegacy: true,
      }),
    ).rejects.toThrow(/403|permission/i);

    const hSubdomain404 = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      workerExtra: { subdomain: { enabled: false, previews_enabled: false } },
      missingSubdomain: true,
    });
    expect(await fetchWorkerSubdomainSnapshot(requireBoundHost(hSubdomain404.host))).toEqual({
      enabled: false,
      previewsEnabled: false,
      legacyRouteMissing: true,
    });
  });

  it("rejects positive deployVersion splits below 0.01% while preserving 0% smoke-test splits", () => {
    expect(() =>
      normalizeDeployVersionInput({
        versions: [
          { versionId: V1_UUID, percentage: 0.001 },
          { versionId: V2_UUID, percentage: 99.999 },
        ],
      }),
    ).toThrow(/0 or a finite number between 0\.01 and 100/);
    expect(() =>
      normalizeDeployVersionInput({
        versions: [
          { versionId: V1_UUID, percentage: 0.009999 },
          { versionId: V2_UUID, percentage: 99.990001 },
        ],
      }),
    ).toThrow(/0 or a finite number between 0\.01 and 100/);
    expect(() =>
      normalizeDeployVersionInput({
        versions: [
          { versionId: V1_UUID, percentage: -0.01 },
          { versionId: V2_UUID, percentage: 100.01 },
        ],
      }),
    ).toThrow(/0 or a finite number between 0\.01 and 100/);
    expect(
      normalizeDeployVersionInput({
        versions: [
          { versionId: V1_UUID, percentage: 0.01 },
          { versionId: V2_UUID, percentage: 99.99 },
        ],
      }),
    ).toEqual({
      versions: [
        { versionId: V1_UUID, percentage: 0.01 },
        { versionId: V2_UUID, percentage: 99.99 },
      ],
    });
    expect(
      normalizeDeployVersionInput({
        versions: [
          { versionId: V1_UUID, percentage: -0 },
          { versionId: V2_UUID, percentage: 100 },
        ],
      }),
    ).toEqual({
      versions: [
        { versionId: V1_UUID, percentage: 0 },
        { versionId: V2_UUID, percentage: 100 },
      ],
    });
  });

  it("recomputes expected pages after mid-walk page-size backoff and rejects contradictory empty version pages", async () => {
    const cfOkInfo = (result: unknown, result_info: Record<string, unknown>) =>
      Response.json({ success: true, errors: [], messages: [], result, result_info });
    const versions100 = Array.from({ length: 100 }, (_, i) => ({
      id: `00000190-0000-4000-8000-${(100 - i).toString(16).padStart(12, "0")}`,
      number: 100 - i,
      created_on: "2026-01-19T00:00:00Z",
    }));
    const oldest100 = versions100[99]!.id;

    // 1a. Page 1 returns 40 items (total_pages=3), page 2 triggers body_too_large and backs off to 20-item pages (total_pages=5).
    // Must walk all 100 versions and report the 100th version as displaced rather than stopping at 60 items.
    const hBackoff = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: versions100,
      onGetVersions: (ctx, isModern) => {
        if (isModern) return undefined;
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const requested = Number(ctx.url.searchParams.get("per_page") ?? "100");
        if (page === 1 && requested >= 40) {
          return cfOkInfo(
            { items: versions100.slice(0, 40) },
            { page: 1, per_page: 40, total_pages: 3, total_count: 100 },
          );
        }
        if (page === 2 && requested > 20) {
          return new Response("x".repeat(2 * 1024 * 1024), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const perPage = Math.min(requested, 20);
        const start = (page - 1) * perPage;
        return cfOkInfo(
          { items: versions100.slice(start, start + perPage) },
          { page, per_page: perPage, total_pages: Math.ceil(100 / perPage), total_count: 100 },
        );
      },
    });
    expect(await fetchUploadVersionWindowImpact(requireBoundHost(hBackoff.host))).toEqual({
      displacedRollbackVersion: oldest100,
      displacedRetentionVersion: oldest100,
    });

    // 1b. Same mid-walk backoff when total_count is omitted (only total_pages is returned) still walks all 5 pages.
    const hBackoffPagesOnly = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: versions100,
      onGetVersions: (ctx, isModern) => {
        if (isModern) return undefined;
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const requested = Number(ctx.url.searchParams.get("per_page") ?? "100");
        if (page === 1 && requested >= 40) {
          return cfOkInfo({ items: versions100.slice(0, 40) }, { page: 1, per_page: 40, total_pages: 3 });
        }
        if (page === 2 && requested > 20) {
          return new Response("x".repeat(2 * 1024 * 1024), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const perPage = Math.min(requested, 20);
        const start = (page - 1) * perPage;
        return cfOkInfo(
          { items: versions100.slice(start, start + perPage) },
          { page, per_page: perPage, total_pages: Math.ceil(100 / perPage) },
        );
      },
    });
    expect(await fetchUploadVersionWindowImpact(requireBoundHost(hBackoffPagesOnly.host))).toEqual({
      displacedRollbackVersion: oldest100,
      displacedRetentionVersion: oldest100,
    });

    // 2. Contradictory empty modern versions list (items: [] with total_count/total_pages > 0) must NOT be treated as empty.
    const hContradictoryEmpty = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [],
      versionDetails: { latest: () => cfNotFound("latest 404") },
      onGetVersions: (_ctx, isModern) =>
        isModern
          ? cfOkInfo([], { page: 1, per_page: 1, total_pages: 2, total_count: 2 })
          : cfNotFound("legacy 404"),
    });
    expect(await isModernWorkerVersionsListEmpty(requireBoundHost(hContradictoryEmpty.host))).toBe(false);
    expect(await fetchLatestWorkerVersionState(requireBoundHost(hContradictoryEmpty.host))).toEqual({
      status: "unknown",
    });

    // Legitimately empty modern list (total_count: 0, total_pages: 0) still confirms empty.
    const hTrueEmpty = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [],
      versionDetails: { latest: () => cfNotFound("latest 404") },
      onGetVersions: (_ctx, isModern) =>
        isModern
          ? cfOkInfo([], { page: 1, per_page: 1, total_pages: 0, total_count: 0 })
          : cfNotFound("legacy 404"),
    });
    expect(await isModernWorkerVersionsListEmpty(requireBoundHost(hTrueEmpty.host))).toBe(true);
    expect(await fetchLatestWorkerVersionState(requireBoundHost(hTrueEmpty.host))).toEqual({
      status: "empty",
    });
  });

  it("redacts version UUIDs in assertMatchingVersionId errors and paginates short pages without result_info", async () => {
    expect(() =>
      assertMatchingVersionId(V2_UUID, V1_UUID, "version"),
    ).toThrow(/mismatched version ID/);
    expect(() =>
      assertMatchingVersionId(V2_UUID, V1_UUID, "version"),
    ).not.toThrow(new RegExp(`${V1_UUID}|${V2_UUID}`));
    expect(() => assertMatchingVersionId(V2_UUID, V1_UUID, "legacy version")).toThrow(
      /mismatched legacy version ID/,
    );
    expect(() => assertMatchingVersionId(V2_UUID, V1_UUID, "legacy version")).not.toThrow(
      new RegExp(`${V1_UUID}|${V2_UUID}`),
    );

    const hShort = createHarness({ workerId: WORKER_ID });
    const seenPages: number[] = [];
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [],
      onGetVersions: (ctx, isModern) => {
        if (isModern) return cfNotFound("modern 404");
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        seenPages.push(page);
        if (page === 1) return cfOk({ items: [{ id: V1_UUID, number: 1 }] });
        if (page === 2) return cfOk({ items: [{ id: V2_UUID, number: 2 }] });
        return cfOk({ items: [] });
      },
    });
    const versions = await fetchLiveWorkerVersionsPage(requireBoundHost(hShort.host), {
      page: 1,
      perPage: 10,
      requireItemsArray: true,
    });
    expect(versions?.map((v) => v.id)).toEqual([V1_UUID, V2_UUID]);
    expect(seenPages).toEqual([1, 2, 3]);
  });

  it("refuses setSubdomain apply when baseline or live subdomain state is indeterminate while preserving legacy-only uploadVersion", async () => {
    let subdomainPosts = 0;
    const hConflict = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      workerExtra: { subdomain: { enabled: true, previews_enabled: false } },
      subdomain: { enabled: false, previews_enabled: true },
      onPostSubdomain: () => {
        subdomainPosts += 1;
        return cfOk({ enabled: false, previews_enabled: false });
      },
    });
    const nullBaselineId = await hConflict.bound.submit(
      hConflict.queue,
      "setSubdomain",
      {
        ...normalizeSetSubdomainInput({ enabled: false, previewsEnabled: false }, SCRIPT_NAME),
        effectivePreviewsEnabled: false,
        baseline: { latestVersionId: V1_UUID, latestVersionStatus: "version", subdomainEnabled: null, previewsEnabled: null },
      },
      FENCE,
    );
    await expect(hConflict.applyWithCleanup(nullBaselineId)).rejects.toThrow(/subdomain state could not be verified/i);
    expect(subdomainPosts).toBe(0);

    const concreteBaselineId = await hConflict.bound.submit(
      hConflict.queue,
      "setSubdomain",
      {
        ...normalizeSetSubdomainInput({ enabled: false, previewsEnabled: false }, SCRIPT_NAME),
        effectivePreviewsEnabled: false,
        baseline: { latestVersionId: V1_UUID, latestVersionStatus: "version", subdomainEnabled: true, previewsEnabled: true },
      },
      FENCE,
    );
    await expect(hConflict.applyWithCleanup(concreteBaselineId)).rejects.toThrow(/subdomain state could not be verified/i);
    expect(subdomainPosts).toBe(0);

    // Manually-approved uploadVersion on Worker with omitted previews_enabled + 404 legacy subdomain still passes baseline verification
    let legacyUploads = 0;
    const hLegacy = createHarness({ workerId: WORKER_ID });
    stubSingleWorker({
      workerId: WORKER_ID,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      subdomain: { enabled: true },
      onGetSubdomain: () => cfNotFound("no legacy subdomain"),
      onPostVersions: () => {
        legacyUploads += 1;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const up = await captureUploadPayload(hLegacy.files);
    const upId = await hLegacy.bound.submit(
      hLegacy.queue,
      "uploadVersionAwaitDecision",
      {
        ...up,
        autoApproved: false,
        baseline: { latestVersionId: V1_UUID, latestVersionStatus: "version", subdomainEnabled: true, previewsEnabled: null },
      },
      FENCE,
    );
    await hLegacy.applyWithCleanup(upId);
    expect(legacyUploads).toBe(1);
  });
});


