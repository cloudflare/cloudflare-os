import { describe, expect, it } from "vitest";
import type { ActionKind } from "@gadgets/workshop-shared/gatekeeper";
import {
  assertPurePolicyData,
  compileWithForge,
  deriveOpenApiClientOperations,
  hasAccountOrZoneScope,
  isOperationAllowedForGatekeeperAudience,
  prepareOpenApiForForge,
  renderCompiledCatalogModule,
  resolvePolicySlices,
  scaffoldPolicyBlanks,
  type RawOpenApiDocument,
} from "../scripts/forge-compiler.js";
import {
  PINNED_OPENAPI_SHA256,
  PINNED_OPENAPI_URL,
  compileMetadataFromDocument,
  formatOpenApiSourceForError,
  loadOpenApiRaw,
  loadPolicyConfig,
  parseOpenApiDocument,
  resolveProvenanceOpenApiUrl,
} from "../scripts/compile-cf-metadata.js";
import {
  OPENAPI_SCHEMA_BIN,
  runOpenApiGeneration,
} from "../scripts/generate-openapi.ts";
import {
  CF_ACTIONS,
  CF_OPERATIONS,
  CF_SLICES,
  FORGE_PROVENANCE,
} from "../src/metadata/generated/cf-catalog.js";
import {
  CLOUDFLARE_DYNAMIC_EVALUATORS,
  escalatePolicyHints,
  evaluateCompiledOperationPolicy,
  resolveActionPolicy,
  resolveActionPolicyHints,
  satisfiesDualScopeOAuth,
} from "../src/metadata/evaluators.js";
import {
  CLOUDFLARE_SLICE_REMEDIATION,
  buildSafeDashboardUrl,
  classifyCloudflareUpstreamError,
  getCloudflareSliceRemediation,
  parseRateLimitResetSeconds,
  parseRetryAfterSeconds,
} from "../src/metadata/remediation.js";
import {
  ACCOUNT_PATH_PARAMS,
  DEFAULT_ITEM_SETTINGS_PATH,
  DEFAULT_ITEM_UPLOAD_PATH,
  ITEM_PATH_PARAMS,
  TEST_FORGE_COMPILE_OPTIONS,
  jsonOkResponse,
  jsonRequestBody,
  makeMultipartBlobTransport,
  makeSettingsReadWriteOverlay,
  makeSettingsReadWriteSpec,
  makeTestReadOp,
  makeTestSlice,
  makeTestWriteOp,
  pathParams,
} from "./helpers/forge-test-fixtures.js";
import {
  FAIL_CLOSED_POLICY_HINTS,
  NON_IDEMPOTENT_WRITE_OUTCOME,
  POLICY_TODO,
  defineGatekeeperPolicy,
  evaluateOperationPolicy,
  type GatekeeperOverlayDocument,
  type MetadataActionKind,
} from "../src/metadata/overlay-policy.js";
import { computeGrantedResourcePatterns } from "../src/resource-lifecycle.js";
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _METADATA_ACTION_KIND_MATCHES_KERNEL: AssertExact<MetadataActionKind, ActionKind> = true;
void _METADATA_ACTION_KIND_MATCHES_KERNEL;

const makeUploadOp = (
  methodName: string,
  tag: string,
  label: string,
  fullReplace: NonNullable<
    NonNullable<GatekeeperOverlayDocument["operations"][string]["stateMapping"]>["fullReplace"]
  >,
) =>
  makeTestWriteOp({
    methodName,
    semantics: { access: "write", dataExposure: "content" },
    actionKind: { tag, label },
    delivery: "continue-with-simulation",
    risk: {
      effect: "additive",
      reversibility: "manual",
      blastRadius: "resource",
      costImpact: "none",
      permissionChange: false,
      dataExposure: "content",
    },
    autoApprovable: true,
    stateMapping: {
      fetch: [`GET ${DEFAULT_ITEM_SETTINGS_PATH}`],
      patch: methodName,
      fullReplace,
    },
  });

const makePerDestOverlay = (
  verifiedSpecOmissions?: Record<string, { reason: string; schemaFromWriteOperation?: string }>,
  ignoredReadFields?: Record<string, string>,
): GatekeeperOverlayDocument => ({
  overlay: "per-dest-test",
  slices: { items: makeTestSlice("items") },
  operations: {
    [`GET ${DEFAULT_ITEM_SETTINGS_PATH}`]: makeTestReadOp({ methodName: "getSettings" }),
    "POST /accounts/{account_id}/items/{id}/upload-a": makeUploadOp(
      "uploadA",
      "items.upload_a",
      "Upload A",
      {
        readOperation: `GET ${DEFAULT_ITEM_SETTINGS_PATH}`,
        managedFields: ["managed"],
        ...(verifiedSpecOmissions ? { verifiedSpecOmissions } : {}),
        ...(ignoredReadFields ? { ignoredReadFields } : {}),
      },
    ),
    "POST /accounts/{account_id}/items/{id}/upload-b": makeUploadOp(
      "uploadB",
      "items.upload_b",
      "Upload B",
      {
        readOperation: `GET ${DEFAULT_ITEM_SETTINGS_PATH}`,
        managedFields: ["managed"],
      },
    ),
  },
});

const makeIncompatibleOpenApi = (writeFieldSchema: Record<string, unknown>) =>
  makeSettingsReadWriteSpec({
    title: "Synthetic Read/Write Type Check",
    readPath: DEFAULT_ITEM_SETTINGS_PATH,
    writePath: DEFAULT_ITEM_UPLOAD_PATH,
    writeMethod: "post",
    readOperationId: "items_get_settings",
    writeOperationId: "items_upload",
    readParameters: ITEM_PATH_PARAMS,
    writeParameters: ITEM_PATH_PARAMS,
    readResultSchema: {
      type: "object",
      properties: { usage_model: { type: "string" }, shared: { type: "string" } },
    },
    writeSchema: {
      type: "object",
      properties: { usage_model: writeFieldSchema, shared: { type: "string" } },
    },
  });

const TEST_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const UPLOAD_SCRIPT_OP =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!;
const UPLOAD_WORKER_OP =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"]!;
const UPLOAD_OPS = [UPLOAD_SCRIPT_OP, UPLOAD_WORKER_OP] as const;
const SAFE_UPLOAD_INPUT = {
  keepBindings: true,
  bindings_inherit: "strict",
  keep_assets: true,
  liveBindingsKnown: true,
  hasLiveBindings: false,
  removedInheritedBindingCount: 0,
  liveAssetsKnown: true,
  hasLiveAssets: false,
  liveRuntimeKnown: true,
  runtimeChangedKeys: [] as string[],
  clearedRuntimeKeys: [] as string[],
  previewsEnabledKnown: true,
  previewsEnabled: false,
};
const evalUpload = (
  overrides: Record<string, unknown>,
  op = UPLOAD_SCRIPT_OP,
) =>
  evaluateCompiledOperationPolicy(
    op,
    { ...SAFE_UPLOAD_INPUT, ...overrides },
    CLOUDFLARE_DYNAMIC_EVALUATORS,
  );
const classifyWorkerError = (opts: {
  status: number;
  method?: string;
  path?: string;
  code?: number;
  message?: string;
  slice?: (typeof CF_SLICES)[string];
  omitSlice?: boolean;
  boundValues?: Record<string, string>;
  retryAfterHeader?: string | null;
  rateLimitResetHeader?: string | null;
}) =>
  classifyCloudflareUpstreamError({
    status: opts.status,
    method: opts.method ?? "GET",
    path: opts.path ?? `/accounts/${TEST_ACCOUNT_ID}/workers/scripts/my-worker`,
    ...(opts.omitSlice ? {} : { slice: opts.slice ?? CF_SLICES["worker-script"] }),
    boundValues: opts.boundValues ?? { account_id: TEST_ACCOUNT_ID, script_name: "my-worker" },
    ...(opts.code !== undefined
      ? { body: { success: false, errors: [{ code: opts.code, message: opts.message ?? "err" }] } }
      : {}),
    ...(opts.retryAfterHeader !== undefined ? { retryAfterHeader: opts.retryAfterHeader } : {}),
    ...(opts.rateLimitResetHeader !== undefined
      ? { rateLimitResetHeader: opts.rateLimitResetHeader }
      : {}),
  });

describe("Forge metadata compiler & runtime safety policy", () => {
  it("records real @cloudflare/forge provenance and covers Observability + Workers Deploy slices", () => {
    expect(FORGE_PROVENANCE.forgePackage).toMatch(/^@cloudflare\/forge@/);
    expect(FORGE_PROVENANCE.openApiUrl).toBe(PINNED_OPENAPI_URL);
    expect(FORGE_PROVENANCE.openApiSha256).toBe(PINNED_OPENAPI_SHA256);
    expect(FORGE_PROVENANCE.overlaySha256).toMatch(/^[a-f0-9]{64}$/);
    expect(FORGE_PROVENANCE.totalForgeMethods).toBeGreaterThan(3000);
    expect(FORGE_PROVENANCE.totalConfirmationMethods).toBeGreaterThan(100);
    expect(FORGE_PROVENANCE.totalHiddenMethods).toBeGreaterThan(0);
    expect(FORGE_PROVENANCE.compiledSlices).toBe(3);
    expect(FORGE_PROVENANCE.overlaidOperations).toBe(23);
    expect(FORGE_PROVENANCE.compiledActions).toBe(16);
    const expectedSlices = ["account-observability", "worker-observability", "worker-script"];
    expect(Object.keys(CF_SLICES).toSorted()).toEqual(expectedSlices.toSorted());

    for (const op of Object.values(CF_OPERATIONS)) {
      expect(op.forgeGroup.length).toBeGreaterThan(0);
      expect(op.forgeMethod.length).toBeGreaterThan(0);
    }
    const getScriptContentOp =
      CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}"];
    expect(getScriptContentOp).toBeDefined();
    expect(getScriptContentOp.methodName).toBe("getScriptContent");
    expect(getScriptContentOp.access).toBe("read");
    expect(getScriptContentOp.dataExposure).toBe("content");
  });

  it("compiles every Workers Deploy ActionKind with expected approval floors and upstream confirmation clamping", () => {
    const expectedActions: ReadonlyArray<readonly [string, boolean, string, boolean]> = [
      ["observability.telemetry_query.save", false, "await-decision", false],
      ["worker.script.create", false, "await-decision", false],
      ["worker.resource.version.create", true, "continue-with-simulation", false],
      ["worker.resource.version.create_config", false, "continue-with-simulation", false],
      ["worker.resource.version.deploy", false, "await-decision", false],
      ["worker.version.upload", true, "continue-with-simulation", false],
      ["worker.version.upload_config", false, "continue-with-simulation", false],
      ["worker.deployment.deploy", false, "await-decision", false],
      ["worker.deployment.rollback", false, "await-decision", false],
      ["worker.subdomain.update", false, "await-decision", false],
      ["worker.secret.put", false, "await-decision", false],
      ["worker.secret.delete", false, "await-decision", true],
      ["worker.script.delete", false, "await-decision", true],
      ["worker.script.force_delete", false, "await-decision", true],
      ["worker.resource.delete", false, "await-decision", true],
      ["worker.resource.force_delete", false, "await-decision", true],
    ];
    expect(Object.keys(CF_ACTIONS).toSorted()).toEqual(
      expectedActions.map(([tag]) => tag).toSorted(),
    );

    for (const [tag, autoApprovable, delivery, forgeConfirm] of expectedActions) {
      const action = CF_ACTIONS[tag]!;
      const resolved = resolveActionPolicy(tag);
      expect(resolved.kind.tag).toBe(tag);
      expect(resolved.autoApprovable, tag).toBe(autoApprovable);
      expect(resolved.delivery, tag).toBe(delivery);
      expect(action.forgeRequiresConfirmation, tag).toBe(forgeConfirm);
      if (forgeConfirm) expect(action.forgeConfirmationText, tag).toBeTruthy();
    }
  });

  it("invokes real @cloudflare/forge parse() for x-gatekeeper delivery, x-forge-require-confirmation clamping, x-forge-sensitive extraction, and ASCII-only codegen", () => {
    const widgetParams = pathParams("account_id", "widget_id");
    const syntheticOpenApi = {
      openapi: "3.0.3",
      info: { title: "Synthetic Cloudflare API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          put: {
            operationId: "widgets_update",
            summary: "Update a widget",
            "x-forge-require-confirmation": "This mutates a production widget.",
            "x-api-token-group": ["Widgets Write"],
            parameters: widgetParams,
            requestBody: jsonRequestBody({
              type: "object",
              properties: {
                name: { type: "string" },
                api_secret: { type: "string", "x-forge-sensitive": true },
              },
            }),
            responses: { "200": { description: "OK" } },
          },
          delete: {
            operationId: "widgets_delete_hidden",
            summary: "Hidden delete endpoint",
            "x-forge-hidden": true,
            parameters: widgetParams,
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };

    const baseOverlay: GatekeeperOverlayDocument = {
      overlay: "test-1.0.0",
      slices: {
        widget: makeTestSlice("widget", {
          title: "Cloudflare Widget",
          boundParams: ["account_id", "widget_id"],
          dualScope: undefined,
          subresourceFragments: [
            { name: "account", param: "account_id" },
            { name: "widget", param: "widget_id" },
          ],
        }),
      },
      operations: {
        "PUT /accounts/{account_id}/widgets/{widget_id}": makeTestWriteOp({
          family: "Widgets",
          slice: "widget",
          methodName: "updateWidget",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "widget.update", label: "Update widget" },
          delivery: "continue-with-simulation",
          // Overlay optimistically asks for autoApprovable: true,
          // but upstream x-forge-require-confirmation MUST clamp it to false!
          autoApprovable: true,
          writeOnlyRedaction: {
            fields: ["api_secret"],
            redactedFormat: "length-only",
            redactInApprovalCard: true,
            redactInLogsAndErrors: true,
            neverReadBack: true,
          },
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
        }),
      },
    };

    const catalog = compileWithForge(syntheticOpenApi, baseOverlay, {
      forgePackageVersion: "0.4.0-test",
    });
    expect(catalog.provenance.totalForgeMethods).toBe(2);
    expect(catalog.provenance.totalConfirmationMethods).toBe(1);
    expect(catalog.provenance.totalHiddenMethods).toBe(1);

    const op = catalog.operations["PUT /accounts/{account_id}/widgets/{widget_id}"];
    expect(op).toBeDefined();
    expect(op!.confirmation).toBe("This mutates a production widget.");
    expect(op!.sensitiveFields).toContain("api_secret");
    expect(op!.apiTokenGroups).toEqual(["Widgets Write"]);

    const action = catalog.actions["widget.update"];
    expect(action).toBeDefined();
    expect(action!.forgeRequiresConfirmation).toBe(true);
    expect(action!.clampedByForgeConfirmation).toBe(true);
    expect(action!.autoApprovable).toBe(false);
    expect(action!.delivery).toBe("continue-with-simulation");

    const rendered = renderCompiledCatalogModule(catalog);
    // Pure ASCII required by Workers release bundle validation
    expect([...rendered].every((ch) => ch.charCodeAt(0) <= 0x7f)).toBe(true);

    // Fail-closed x-forge-hidden check: overlaying a hidden operation MUST throw unless quirks.allowHidden is true
    const hiddenOverlay: GatekeeperOverlayDocument = {
      ...baseOverlay,
      operations: {
        "DELETE /accounts/{account_id}/widgets/{widget_id}": {
          family: "Widgets",
          slice: "widget",
          methodName: "deleteWidget",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "widget.delete", label: "Delete widget" },
          delivery: "await-decision",
          autoApprovable: false,
          risk: {
            effect: "destructive",
            reversibility: "irreversible",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
        },
      },
    };
    expect(() => compileWithForge(syntheticOpenApi, hiddenOverlay)).toThrow(/x-forge-hidden/);
  });

  it("enforces monotonic policy escalation so runtime logic can never weaken Forge-compiled floors", () => {
    const base = resolveActionPolicyHints("worker.script.delete");
    expect(base.effect).toBe("destructive");
    expect(base.reversibility).toBe("irreversible");

    // Attempt to downgrade via escalation overrides MUST keep the stricter Forge-compiled values
    const attemptedDowngrade = escalatePolicyHints(base, {
      effect: "none",
      reversibility: "automatic",
      blastRadius: "item",
      costImpact: "none",
      permissionChange: false,
      dataExposure: "none",
    });
    expect(attemptedDowngrade).toEqual(base);

    const escalatedAction = resolveActionPolicy("worker.script.delete", {
      autoApprovable: true,
      policyHints: { effect: "none", dataExposure: "public" },
    } as unknown as Parameters<typeof resolveActionPolicy>[1]);
    expect(escalatedAction.autoApprovable).toBe(false);
    expect(escalatedAction.policyHints.effect).toBe("destructive");
    expect(escalatedAction.policyHints.dataExposure).toBe("public");
    // Escalating worker.version.upload with autoApprovable: false clamps autoApprovable to false
    const escalatedUpload = resolveActionPolicy("worker.version.upload", {
      autoApprovable: false,
      policyHints: { effect: "modify", permissionChange: true },
    });
    expect(escalatedUpload.autoApprovable).toBe(false);
    expect(escalatedUpload.policyHints.effect).toBe("modify");
    expect(escalatedUpload.policyHints.permissionChange).toBe(true);
  });

  it("evaluates worker-version-upload dynamic policy and fails closed on unmapped operations", () => {
    expect(UPLOAD_SCRIPT_OP).toBeDefined();

    // Code-only upload preserving bindings & static assets with live runtime verified and preview URLs disabled stays auto-approvable
    const codeOnly = evalUpload({});
    expect(codeOnly.effectiveAccess).toBe("write");
    expect(codeOnly.autoApprovable).toBe(true);
    expect(codeOnly.delivery).toBe("continue-with-simulation");
    expect(codeOnly.policyHints.permissionChange).toBe(false);
    expect(codeOnly.escalationReason).toBeUndefined();

    // Omitting or enabling preview URLs fails closed out of auto-approval to await-decision
    const unknownPreviews = evaluateCompiledOperationPolicy(
      UPLOAD_SCRIPT_OP,
      { keepBindings: true },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(unknownPreviews.autoApprovable).toBe(false);
    expect(unknownPreviews.delivery).toBe("await-decision");
    expect(unknownPreviews.policyHints.dataExposure).toBe("public");
    expect(unknownPreviews.escalationReason).toContain("subdomain state unknown");

    const enabledPreviews = evalUpload({ previewsEnabled: true });
    expect(enabledPreviews.autoApprovable).toBe(false);
    expect(enabledPreviews.delivery).toBe("await-decision");
    expect(enabledPreviews.policyHints.dataExposure).toBe("public");
    expect(enabledPreviews.escalationReason).toContain("preview URLs are enabled");

    // Durable Object exports reconciliation / migrations escalate out of auto-approval
    const withExports = evalUpload({ exports: { MyDO: { type: "durable_object" } } });
    expect(withExports.autoApprovable).toBe(false);
    expect(withExports.delivery).toBe("await-decision");
    expect(withExports.policyHints.effect).toBe("destructive");
    expect(withExports.escalationReason).toContain("Durable Object exports reconciliation");

    const withMigrations = evalUpload({ migrations: { new_classes: ["MyDO"] } });
    expect(withMigrations.autoApprovable).toBe(false);
    expect(withMigrations.delivery).toBe("await-decision");
    expect(withMigrations.policyHints.effect).toBe("destructive");
    expect(withMigrations.escalationReason).toContain("Durable Object migrations");

    // Explicit non-secret bindings and dropping inherited bindings escalate to manual review + permissionChange
    const explicitBindings = evalUpload({
      bindings: [{ name: "APP_KV", type: "kv_namespace", namespace_id: "ns-1" }],
    });
    expect(explicitBindings.autoApprovable).toBe(false);
    expect(explicitBindings.delivery).toBe("continue-with-simulation");
    expect(explicitBindings.policyHints.permissionChange).toBe(true);
    expect(explicitBindings.escalationReason).toContain("explicit binding");

    const dropBindings = evalUpload({ keepBindings: false });
    expect(dropBindings.autoApprovable).toBe(false);
    expect(dropBindings.delivery).toBe("continue-with-simulation");
    expect(dropBindings.policyHints.effect).toBe("modify");
    expect(dropBindings.policyHints.permissionChange).toBe(true);
    expect(dropBindings.escalationReason).toContain("keepBindings: false");

    // Changing compatibilityDate, compatibilityFlags, clearing flags, or changing usageModel escalates
    const noLiveDiff = { liveRuntimeKnown: undefined, runtimeChangedKeys: undefined, clearedRuntimeKeys: undefined };
    const compatChange = evalUpload({
      ...noLiveDiff,
      compatibilityDate: "2026-04-01",
      compatibilityFlags: ["nodejs_compat"],
    });
    expect(compatChange.autoApprovable).toBe(false);
    expect(compatChange.escalationReason).toContain("compatibility_date");
    expect(compatChange.escalationReason).toContain("compatibility flag");

    const clearCompatFlags = evalUpload({ ...noLiveDiff, compatibilityFlags: [] });
    expect(clearCompatFlags.autoApprovable).toBe(false);
    expect(clearCompatFlags.escalationReason).toContain("clears compatibility flags");

    const usageChange = evalUpload({ ...noLiveDiff, usageModel: "unbound" });
    expect(usageChange.autoApprovable).toBe(false);
    expect(usageChange.policyHints.costImpact).toBe("metered");
    expect(usageChange.escalationReason).toContain("usage_model");

    // Unmapped operation MUST fail closed
    const unmapped = evaluateCompiledOperationPolicy(undefined, {}, CLOUDFLARE_DYNAMIC_EVALUATORS);
    expect(unmapped.effectiveAccess).toBe("write");
    expect(unmapped.autoApprovable).toBe(false);
    expect(unmapped.delivery).toBe("await-decision");
    expect(unmapped.policyHints.effect).toBe("destructive");
  });

  it("classifies upstream Worker Script errors deterministically without leaking raw upstream text and validates dashboard URLs", () => {
    const dashUrl = `https://dash.cloudflare.com/${TEST_ACCOUNT_ID}/workers-and-pages`;
    const cases: ReadonlyArray<{
      status: number;
      method: string;
      path: string;
      code: number;
      canary: string;
      kind: string;
      action?: string;
      checkCodeInSummary?: boolean;
      checkDash?: boolean;
    }> = [
      { status: 403, method: "POST", path: `/accounts/${TEST_ACCOUNT_ID}/workers/scripts/edge/versions`, code: 10023, canary: "SECRET_RAW_CANARY", kind: "missing_permission", action: "reconnect_token", checkDash: true },
      { status: 400, method: "POST", path: `/accounts/${TEST_ACCOUNT_ID}/workers/scripts/edge/versions`, code: 10037, canary: "Max scripts reached", kind: "quota_exceeded", action: "open_dashboard", checkDash: true },
      { status: 404, method: "GET", path: `/accounts/${TEST_ACCOUNT_ID}/workers/scripts/missing/settings`, code: 10007, canary: "Script not found", kind: "resource_not_found", action: "check_input" },
      { status: 400, method: "PUT", path: `/accounts/${TEST_ACCOUNT_ID}/workers/scripts/edge/secrets`, code: 10215, canary: "SECRET_RAW_CANARY", kind: "invalid_request", action: "check_input", checkCodeInSummary: true, checkDash: true },
      { status: 400, method: "POST", path: `/accounts/${TEST_ACCOUNT_ID}/workers/scripts/edge/versions`, code: 10021, canary: "SECRET_SYNTAX_CANARY", kind: "invalid_request", action: "check_input", checkCodeInSummary: true },
      { status: 404, method: "GET", path: `/accounts/${TEST_ACCOUNT_ID}/workers/scripts/edge/versions/missing-ver`, code: 100146, canary: "SECRET_VER_CANARY", kind: "resource_not_found", action: "check_input", checkCodeInSummary: true },
      { status: 404, method: "DELETE", path: `/accounts/${TEST_ACCOUNT_ID}/workers/scripts/edge/secrets/MISSING`, code: 10056, canary: "SECRET_MISSING_CANARY", kind: "resource_not_found", action: "check_input", checkCodeInSummary: true },
      { status: 400, method: "POST", path: `/accounts/${TEST_ACCOUNT_ID}/workers/scripts/edge/deployments`, code: 10210, canary: "SECRET_DEPLOY_CANARY", kind: "invalid_request", action: "check_input", checkCodeInSummary: true },
      { status: 409, method: "POST", path: `/accounts/${TEST_ACCOUNT_ID}/workers/workers`, code: 10040, canary: "SECRET_CONFLICT_CANARY", kind: "invalid_request", checkCodeInSummary: true },
      { status: 400, method: "POST", path: `/accounts/${TEST_ACCOUNT_ID}/workers/workers`, code: 100315, canary: "SECRET_PREVIEW_CANARY", kind: "invalid_request", checkCodeInSummary: true },
    ];
    for (const c of cases) {
      const res = classifyWorkerError({
        status: c.status,
        method: c.method,
        path: c.path,
        code: c.code,
        message: c.canary,
        boundValues: { account_id: TEST_ACCOUNT_ID, script_name: "edge" },
      });
      expect(res.kind, String(c.code)).toBe(c.kind);
      expect(res.confidence, String(c.code)).toBe("exact-code");
      if (c.action) expect(res.action, String(c.code)).toBe(c.action);
      if (c.checkCodeInSummary) expect(res.summary, String(c.code)).toContain(String(c.code));
      if (c.canary.startsWith("SECRET_")) expect(res.summary, String(c.code)).not.toContain(c.canary);
      if (c.checkDash) expect(res.dashboardUrl, String(c.code)).toBe(dashUrl);
    }

    const ambiguous = classifyWorkerError({
      status: 403,
      path: "/accounts/{accountId}/workers/scripts/edge/settings",
      omitSlice: true,
      code: 10000,
      message: "Authentication error",
      boundValues: { account_id: TEST_ACCOUNT_ID, script_name: "edge" },
    });
    expect(ambiguous.kind).toBe("missing_permission");

    // Dashboard URL sanitizer rejects non-32-hex account_id and traversal
    expect(
      buildSafeDashboardUrl("/{account_id}/workers-and-pages", { account_id: "../evil" }),
    ).toBe("https://dash.cloudflare.com/");
    expect(
      buildSafeDashboardUrl("/{account_id}/workers-and-pages", { account_id: TEST_ACCOUNT_ID }),
    ).toBe(dashUrl);
  });

  it("models coarse vs per-Worker DualScopeSpec (oauthAnyOf) and upstream code 10104 remediation", () => {
    const accountObsDual = CF_SLICES["account-observability"]!.dualScope!;
    const workerObs = CF_SLICES["worker-observability"]!;
    const workerObsDual = workerObs.dualScope!;
    const workerScriptDual = CF_SLICES["worker-script"]!.dualScope!;

    expect(workerObsDual.supportsResourceScopedGrants).toBe(true);
    expect(workerScriptDual.supportsResourceScopedGrants).toBe(true);

    // Account-wide observability requires workers-observability.read; per-Worker metadata_read alone is not enough.
    expect(satisfiesDualScopeOAuth(accountObsDual, ["workers-observability.read"])).toBe(true);
    expect(satisfiesDualScopeOAuth(accountObsDual, ["workers-scripts.metadata_read"])).toBe(false);

    // Per-Worker observability requires both workers-observability.read and workers-scripts.metadata_read.
    expect(
      satisfiesDualScopeOAuth(workerObsDual, [
        "workers-observability.read",
        "workers-scripts.metadata_read",
      ]),
    ).toBe(true);
    expect(satisfiesDualScopeOAuth(workerObsDual, ["workers-observability.read"])).toBe(false);
    expect(satisfiesDualScopeOAuth(workerObsDual, ["workers-scripts.metadata_read"])).toBe(false);
    expect(satisfiesDualScopeOAuth(workerObsDual, ["user-details.read"])).toBe(false);
    expect(computeGrantedResourcePatterns(CF_SLICES, ["workers-observability.read"])).toEqual([
      "https://dash.cloudflare.com/:accountId/workers-and-pages/observability",
    ]);
    expect(
      computeGrantedResourcePatterns(CF_SLICES, [
        "workers-observability.read",
        "workers-scripts.metadata_read",
      ]),
    ).toEqual([
      "https://dash.cloudflare.com/:accountId/workers-and-pages/observability",
      "https://dash.cloudflare.com/:accountId/workers/services/view/:workerName/production/observability",
    ]);
    // Worker script deploy accepts either Editor (metadata_read + edit) or Admin (+ workers-scripts.admin).
    expect(
      satisfiesDualScopeOAuth(workerScriptDual, [
        "workers-scripts.metadata_read",
        "workers-scripts.edit",
      ]),
    ).toBe(true);
    expect(
      satisfiesDualScopeOAuth(workerScriptDual, [
        "workers-scripts.metadata_read",
        "workers-scripts.edit",
        "workers-scripts.admin",
      ]),
    ).toBe(true);
    expect(satisfiesDualScopeOAuth(workerScriptDual, ["workers-scripts.metadata_read"])).toBe(
      false,
    );

    // Upstream wobs/vega code 10104 maps deterministically to missing_permission -> reconnect_token without leaking raw text.
    const accountId = "0123456789abcdef0123456789abcdef";
    const code10104 = classifyCloudflareUpstreamError({
      status: 403,
      method: "POST",
      path: `/accounts/${accountId}/workers/observability/telemetry/query`,
      slice: workerObs,
      boundValues: { account_id: accountId, worker_name: "edge-api" },
      body: {
        success: false,
        errors: [{ code: 10104, message: "SECRET_10104_CANARY: missing permission" }],
      },
    });
    expect(code10104.kind).toBe("missing_permission");
    expect(code10104.action).toBe("reconnect_token");
    expect(code10104.confidence).toBe("exact-code");
    expect(code10104.matchedCode).toBe(10104);
    expect(code10104.summary).toContain("10104");
    expect(code10104.summary).not.toContain("SECRET_10104_CANARY");
    expect(code10104.steps.join(" ")).toContain("Workers Observability Read");
    expect(code10104.dashboardUrl).toBe(
      `https://dash.cloudflare.com/${accountId}/workers/services/view/edge-api/production/observability`,
    );
  });

  it("compiles and validates declarative stateMapping metadata across Worker mutations", () => {
    const uploadOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"];
    expect(uploadOp?.stateMapping).toMatchObject({
      fetch: [
        "GET /accounts/{account_id}/workers/scripts/{script_name}/settings",
        "GET /accounts/{account_id}/workers/scripts/{script_name}/secrets",
        "GET /accounts/{account_id}/workers/scripts/{script_name}/subdomain",
        "GET /accounts/{account_id}/workers/scripts/{script_name}/versions",
        "GET /accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}",
        "GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}",
      ],
      patch: "uploadVersion",
      provisionalId: {
        prefix: "prov:ver:",
        resultField: "provisionalVersionId",
        responsePath: "result.id",
      },
      staleDiffGuard: true,
      fullReplaceProjection: {
        autoCarryFields: [
          "cache_options",
          "compatibility_date",
          "compatibility_flags",
          "limits",
          "placement",
          "usage_model",
        ],
        managedFields: ["annotations", "bindings", "keep_bindings", "main_module"],
        ignoredReadFields: [
          "exports_reconciliation",
          "logpush",
          "observability",
          "tags",
          "tail_consumers",
        ],
        unreadableWriteFields: ["exports", "migrations", "package_dependencies"],
        verifiedSpecOmissions: {
          limits: expect.stringContaining("Wrangler createWorkerUploadForm"),
          placement: expect.stringContaining("Wrangler createWorkerUploadForm"),
        },
      },
    });

    const resourceVersionOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"];
    expect(resourceVersionOp?.stateMapping?.fullReplaceProjection).toMatchObject({
      autoCarryFields: [
        "cache_options",
        "compatibility_date",
        "compatibility_flags",
        "limits",
        "placement",
        "usage_model",
      ],
      managedFields: ["annotations", "bindings", "main_module", "modules"],
      ignoredReadFields: [
        "exports_reconciliation",
        "logpush",
        "observability",
        "tags",
        "tail_consumers",
      ],
      unreadableWriteFields: [
        "assets",
        "containers",
        "env",
        "exports",
        "migrations",
        "package_dependencies",
      ],
    });
    expect(
      resourceVersionOp?.stateMapping?.fullReplaceProjection?.verifiedSpecOmissions,
    ).toBeUndefined();

    const deployOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/deployments"];
    expect(deployOp?.stateMapping?.dependsOn).toEqual(["versions[].versionId"]);
    expect(deployOp?.stateMapping?.staleDiffGuard).toBe(true);
    expect(CF_ACTIONS["worker.deployment.rollback"]?.stateMapping?.patch).toBe(
      "rollbackDeployment",
    );
    expect(CF_ACTIONS["worker.deployment.rollback"]?.stateMapping?.dependsOn).toEqual([]);
    expect(CF_ACTIONS["worker.secret.delete"]?.stateMapping?.patch).toBe("deleteSecret");
    expect(CF_ACTIONS["worker.script.delete"]?.stateMapping?.patch).toBe("deleteScript");

    // Invalid stateMapping.fetch referencing a non-existent operation must fail closed at compile time
    const badOverlay: GatekeeperOverlayDocument = {
      overlay: "bad-state-mapping",
      slices: {
        widget: makeTestSlice("widget", {
          title: "Widget",
          boundParams: ["account_id", "widget_id"],
          dualScope: undefined,
          subresourceFragments: [
            { name: "account", param: "account_id" },
            { name: "widget", param: "widget_id" },
          ],
        }),
      },
      operations: {
        "PUT /accounts/{account_id}/widgets/{widget_id}": makeTestWriteOp({
          family: "Widgets",
          slice: "widget",
          methodName: "updateWidget",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "widget.update", label: "Update widget" },
          stateMapping: {
            fetch: ["GET /accounts/{account_id}/widgets/{widget_id}/missing"],
            patch: "updateWidget",
          },
        }),
      },
    };
    const syntheticOpenApi = {
      openapi: "3.0.3",
      info: { title: "Synthetic", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          put: {
            operationId: "widgets_update",
            parameters: pathParams("account_id", "widget_id"),
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };
    expect(() => compileWithForge(syntheticOpenApi, badOverlay)).toThrow(
      /stateMapping\.fetch references unknown overlaid operation/,
    );
  });

  it("compiles and validates declarative confinement metadata across observability endpoints", () => {
    const queryOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/observability/telemetry/query"];
    const keysOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/observability/telemetry/keys"];
    const valuesOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/observability/telemetry/values"];

    expect(queryOp?.confinement).toEqual({
      scopeField: "$metadata.service",
      boundParam: "worker_name",
      tokenScopeCoarserThanBoundResource: true,
      requiredFilterCombination: "and",
      filterBounds: { maxDepth: 3, maxNodes: 100 },
      fieldAliases: [{ stripPrefix: "source." }],
      filterUnreliable: false,
      postFilter: {
        rowField: "$metadata.service",
        logEvent: "observability.scope_filter.ignored",
      },
      modePolicies: {
        allowedViews: ["events", "invocations", "calculations"],
        traces: "reject-when-scoped",
        calculations: "filter-only-unverifiable",
      },
      redactFilterErrors: true,
    });
    expect(keysOp?.confinement?.filterUnreliable).toBe(true);
    expect(keysOp?.confinement?.fallbackOperation).toBe(queryOp?.key);
    expect(valuesOp?.confinement?.filterUnreliable).toBe(true);
    expect(valuesOp?.confinement?.fallbackOperation).toBe(queryOp?.key);

    const syntheticOpenApi = {
      openapi: "3.0.3",
      info: { title: "Synthetic Confinement", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/telemetry/keys": {
          post: {
            operationId: "telemetry_keys",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "OK" } },
          },
        },
        "/accounts/{account_id}/telemetry/values": {
          post: {
            operationId: "telemetry_values",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "OK" } },
          },
        },
        "/accounts/{account_id}/telemetry/mutate": {
          post: {
            operationId: "telemetry_mutate",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };

    const baseConfinement = {
      scopeField: "$metadata.service",
      boundParam: "worker_name",
      tokenScopeCoarserThanBoundResource: true,
      filterBounds: { maxDepth: 3, maxNodes: 100 },
      fieldAliases: [{ stripPrefix: "source." }],
      postFilter: {
        rowField: "$metadata.service",
        logEvent: "observability.scope_filter.ignored",
      },
      modePolicies: { traces: "reject-when-scoped" as const },
      redactFilterErrors: true,
    };

    const makeOverlay = (
      keysConfinement: NonNullable<GatekeeperOverlayDocument["operations"][string]["confinement"]>,
    ): GatekeeperOverlayDocument => ({
      overlay: "bad-confinement",
      slices: {
        obs: {
          id: "obs",
          title: "Obs",
          boundParams: ["account_id"],
          subresourceFragments: [{ name: "account", param: "account_id" }],
          observerStrategy: "account-or-role-check",
        },
      },
      operations: {
        "POST /accounts/{account_id}/telemetry/keys": {
          family: "Obs",
          slice: "obs",
          methodName: "listKeys",
          semantics: { access: "read", dataExposure: "metadata" },
          confinement: keysConfinement,
        },
        "POST /accounts/{account_id}/telemetry/values": {
          family: "Obs",
          slice: "obs",
          methodName: "listValues",
          semantics: { access: "read", dataExposure: "metadata" },
          confinement: {
            ...baseConfinement,
            filterUnreliable: true,
            fallbackOperation: "POST /accounts/{account_id}/telemetry/keys",
          },
        },
        "POST /accounts/{account_id}/telemetry/mutate": {
          family: "Obs",
          slice: "obs",
          methodName: "mutate",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "obs.mutate", label: "Mutate" },
          delivery: "await-decision",
          autoApprovable: false,
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "account",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
        },
      },
    });

    // 1. filterUnreliable: true without fallbackOperation
    expect(() =>
      compileWithForge(
        syntheticOpenApi,
        makeOverlay({
          ...baseConfinement,
          filterUnreliable: true,
        }),
      ),
    ).toThrow(/declares confinement\.filterUnreliable=true without a fallbackOperation/);

    // 2. fallbackOperation referencing unknown operation
    expect(() =>
      compileWithForge(
        syntheticOpenApi,
        makeOverlay({
          ...baseConfinement,
          filterUnreliable: true,
          fallbackOperation: "POST /accounts/{account_id}/telemetry/missing",
        }),
      ),
    ).toThrow(/confinement\.fallbackOperation references unknown overlaid operation/);

    // 3. fallbackOperation referencing a non-read (write) operation
    expect(() =>
      compileWithForge(
        syntheticOpenApi,
        makeOverlay({
          ...baseConfinement,
          filterUnreliable: true,
          fallbackOperation: "POST /accounts/{account_id}/telemetry/mutate",
        }),
      ),
    ).toThrow(/confinement\.fallbackOperation .* must be a read or dynamic-read operation/);

    // 4. fallbackOperation referencing another filterUnreliable operation
    expect(() =>
      compileWithForge(
        syntheticOpenApi,
        makeOverlay({
          ...baseConfinement,
          filterUnreliable: true,
          fallbackOperation: "POST /accounts/{account_id}/telemetry/values",
        }),
      ),
    ).toThrow(/cannot point to another filterUnreliable operation/);

    // 5. Invalid filterBounds
    expect(() =>
      compileWithForge(
        syntheticOpenApi,
        makeOverlay({
          ...baseConfinement,
          filterBounds: { maxDepth: 0, maxNodes: 100 },
          filterUnreliable: false,
        }),
      ),
    ).toThrow(/filterBounds\.maxDepth must be a positive integer/);

    // 6. Invalid postFilter.rowField (empty segment, whitespace, or prototype traversal)
    for (const badRowField of ["$metadata..service", " $metadata.service", "__proto__.service", "$metadata.constructor"]) {
      expect(() =>
        compileWithForge(
          syntheticOpenApi,
          makeOverlay({
            ...baseConfinement,
            filterUnreliable: false,
              postFilter: {
                rowField: badRowField,
                logEvent: "test.filter_ignored",
              },
          }),
        ),
      ).toThrow(/postFilter\.rowField must be a valid dot-separated field path/);
    }
  });

  it("keeps worker-version-upload auto-approvable when echoing unchanged runtime settings against live state", () => {
    const evaluator = CLOUDFLARE_DYNAMIC_EVALUATORS["worker-version-upload"]!;

    const unchangedEcho = evaluator({
      keepBindings: true,
      bindings_inherit: "strict",
      keep_assets: true,
      liveBindingsKnown: true,
      removedInheritedBindingCount: 0,
      previewsEnabledKnown: true,
      previewsEnabled: false,
      compatibilityDate: "2026-01-01",
      compatibilityFlags: ["nodejs_compat"],
      usageModel: "standard",
      settings: { placement: null, limits: { cpu_ms: 50 } },
      liveRuntimeKnown: true,
      runtimeChangedKeys: [],
      clearedRuntimeKeys: [],
    });
    expect(unchangedEcho).toEqual({});
    const changedLimits = evaluator({
      keepBindings: true,
      compatibilityDate: "2026-01-01",
      settings: { limits: { cpu_ms: 100 } },
      liveRuntimeKnown: true,
      runtimeChangedKeys: ["limits"],
      clearedRuntimeKeys: [],
    });
    expect(changedLimits?.forbidAutoApprove).toBe(true);
    expect(changedLimits?.reason).toContain("changes limits");
    expect(changedLimits?.reason).not.toContain("changes compatibility_date");

    const clearedPlacement = evaluator({
      keepBindings: true,
      settings: { placement: null },
      liveRuntimeKnown: true,
      runtimeChangedKeys: ["placement"],
      clearedRuntimeKeys: ["placement"],
    });
    expect(clearedPlacement?.forbidAutoApprove).toBe(true);
    expect(clearedPlacement?.reason).toContain("clears placement");

    const clearedFlags = evaluator({
      keepBindings: true,
      compatibilityFlags: [],
      liveRuntimeKnown: true,
      runtimeChangedKeys: ["compatibility_flags"],
      clearedRuntimeKeys: ["compatibility_flags"],
    });
    expect(clearedFlags?.forbidAutoApprove).toBe(true);
    expect(clearedFlags?.reason).toContain("clears compatibility flags");

    const replaceZeroInherited = evaluator({
      keepBindings: false,
      bindings: [{ name: "STAGE", type: "plain_text" }],
      liveRuntimeKnown: true,
      removedInheritedBindingCount: 0,
    });
    expect(replaceZeroInherited?.forbidAutoApprove).toBe(true);
    expect(replaceZeroInherited?.reason).toContain(
      "replaces Worker binding table (keepBindings: false)",
    );
    expect(replaceZeroInherited?.reason).not.toContain("drops");

    const dropInherited = evaluator({
      keepBindings: false,
      bindings: [{ name: "STAGE", type: "plain_text" }],
      liveRuntimeKnown: true,
      removedInheritedBindingCount: 2,
    });
    expect(dropInherited?.forbidAutoApprove).toBe(true);
    expect(dropInherited?.reason).toContain(
      "replaces Worker binding table (keepBindings: false)",
    );
    expect(dropInherited?.reason).not.toContain("2");

    const dropInheritedKeepTrue = evaluator({
      keepBindings: true,
      liveBindingsKnown: true,
      liveAssetsKnown: true,
      hasLiveAssets: false,
      liveRuntimeKnown: true,
      previewsEnabledKnown: true,
      previewsEnabled: false,
      runtimeChangedKeys: [],
      clearedRuntimeKeys: [],
      removedInheritedBindingCount: 2,
    });
    expect(dropInheritedKeepTrue?.forbidAutoApprove).toBe(true);
    expect(dropInheritedKeepTrue?.reason).toContain("drops inherited Worker bindings");
    expect(dropInheritedKeepTrue?.reason).not.toContain("2");
  });

  it("escalates create-and-deploy (deploy: true) out of auto-approval to await-decision", () => {
    const createVersionOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"];
    expect(createVersionOp).toBeDefined();

    const uploadOnly = evaluateCompiledOperationPolicy(
      createVersionOp,
      {
        keepBindings: true,
        liveBindingsKnown: true,
        hasLiveBindings: false,
        liveAssetsKnown: true,
        hasLiveAssets: false,
        liveRuntimeKnown: true,
        runtimeChangedKeys: [],
        clearedRuntimeKeys: [],
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(uploadOnly.actionKind?.tag).toBe("worker.resource.version.create");
    expect(uploadOnly.autoApprovable).toBe(true);
    expect(uploadOnly.delivery).toBe("continue-with-simulation");

    const explicitNoDeploy = evaluateCompiledOperationPolicy(
      createVersionOp,
      {
        keepBindings: true,
        liveBindingsKnown: true,
        hasLiveBindings: false,
        liveAssetsKnown: true,
        hasLiveAssets: false,
        deploy: false,
        liveRuntimeKnown: true,
        runtimeChangedKeys: [],
        clearedRuntimeKeys: [],
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(explicitNoDeploy.actionKind?.tag).toBe("worker.resource.version.create");
    expect(explicitNoDeploy.autoApprovable).toBe(true);

    const noDeployWithExports = evaluateCompiledOperationPolicy(
      createVersionOp,
      {
        keepBindings: true,
        deploy: false,
        previewsEnabledKnown: true,
        previewsEnabled: false,
        exports: { MyDO: { type: "durable_object" } },
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(noDeployWithExports.autoApprovable).toBe(false);
    expect(noDeployWithExports.delivery).toBe("await-decision");
    expect(noDeployWithExports.policyHints.effect).toBe("destructive");

    const immediateDeploy = evaluateCompiledOperationPolicy(
      createVersionOp,
      { keepBindings: true, deploy: true, previewsEnabledKnown: true, previewsEnabled: false },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(immediateDeploy.actionKind?.tag).toBe("worker.resource.version.deploy");
    expect(immediateDeploy.autoApprovable).toBe(false);
    expect(immediateDeploy.delivery).toBe("await-decision");
    expect(immediateDeploy.policyHints.costImpact).toBe("metered");
    expect(immediateDeploy.policyHints.dataExposure).toBe("public");
    expect(immediateDeploy.escalationReason).toContain("deploy query parameter");
  });

  it("fails closed when a required dynamic evaluator is missing or throws", () => {
    const uploadOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"];
    expect(uploadOp).toBeDefined();

    const missingEvaluator = evaluateOperationPolicy(
      CF_ACTIONS,
      uploadOp,
      { keepBindings: false, bindings: [{ name: "DB", type: "d1" }] },
      {},
    );
    expect(missingEvaluator.effectiveAccess).toBe("write");
    expect(missingEvaluator.autoApprovable).toBe(false);
    expect(missingEvaluator.delivery).toBe("await-decision");
    expect(missingEvaluator.policyHints).toEqual(FAIL_CLOSED_POLICY_HINTS);
    expect(missingEvaluator.escalationReason).toContain(
      'Required dynamic evaluator "worker-version-upload" is missing',
    );
    const throwingEvaluator = evaluateOperationPolicy(
      CF_ACTIONS,
      uploadOp,
      { keepBindings: true },
      {
        "worker-version-upload": () => {
          throw new Error("evaluator boom");
        },
      },
    );
    expect(throwingEvaluator.effectiveAccess).toBe("write");
    expect(throwingEvaluator.autoApprovable).toBe(false);
    expect(throwingEvaluator.delivery).toBe("await-decision");
    expect(throwingEvaluator.policyHints).toEqual(FAIL_CLOSED_POLICY_HINTS);
    expect(throwingEvaluator.escalationReason).toContain(
      'Dynamic evaluator "worker-version-upload" threw unexpectedly; failing closed.',
    );
    expect(throwingEvaluator.escalationReason).not.toContain("evaluator boom");
  });

  it("escalates JSON env binding changes and explicit empty bindings/env without keepBindings: true", () => {
    const jsonUploadOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"];
    expect(jsonUploadOp).toBeDefined();

    const envChange = evaluateCompiledOperationPolicy(jsonUploadOp, {
      env: { MY_VAR: { type: "plain_text", text: "hello" } },
    });
    expect(envChange.autoApprovable).toBe(false);
    expect(envChange.escalationReason).toContain("explicit env binding");
    expect(envChange.policyHints.permissionChange).toBe(true);
    const emptyBindingsOmittedKeep = evaluateCompiledOperationPolicy(jsonUploadOp, {
      bindings: [],
    });
    expect(emptyBindingsOmittedKeep.autoApprovable).toBe(false);
    expect(emptyBindingsOmittedKeep.policyHints.permissionChange).toBe(true);

    const emptyEnvOmittedKeep = evaluateCompiledOperationPolicy(jsonUploadOp, {
      env: {},
    });
    expect(emptyEnvOmittedKeep.autoApprovable).toBe(false);
    expect(emptyEnvOmittedKeep.policyHints.permissionChange).toBe(true);

    const emptyBindingsWithKeep = evaluateCompiledOperationPolicy(jsonUploadOp, {
      keepBindings: true,
      liveBindingsKnown: true,
      hasLiveBindings: false,
      liveAssetsKnown: true,
      hasLiveAssets: false,
      liveRuntimeKnown: true,
      runtimeChangedKeys: [],
      clearedRuntimeKeys: [],
      previewsEnabledKnown: true,
      previewsEnabled: false,
      bindings: [],
    });
    expect(emptyBindingsWithKeep.autoApprovable).toBe(true);
  });
  it("enforces secret redaction, admin scope metadata, fail-closed post-dispatch outcomes, and bound worker_id", () => {
    expect(CF_SLICES["worker-script"]?.boundParams).toContain("worker_id");
    expect(
      CF_OPERATIONS["GET /accounts/{account_id}/workers/workers/{worker_id}"]?.dtsSignature,
    ).not.toContain("worker_id");
    expect(
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"]
        ?.dtsSignature,
    ).not.toContain("worker_id");
    expect(
      CF_OPERATIONS["DELETE /accounts/{account_id}/workers/workers/{worker_id}"]?.dtsSignature,
    ).not.toContain("worker_id");

    const putSecret =
      CF_OPERATIONS["PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets"];
    expect(putSecret?.writeOnlyRedaction?.fields).toEqual(["text", "key_base64", "key_jwk"]);
    expect(putSecret?.sensitiveFields).toEqual(
      expect.arrayContaining(["text", "key_base64", "key_jwk"]),
    );

    for (const adminOpKey of [
      "PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets",
      "DELETE /accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
      "POST /accounts/{account_id}/workers/workers",
      "DELETE /accounts/{account_id}/workers/scripts/{script_name}",
      "DELETE /accounts/{account_id}/workers/workers/{worker_id}",
    ]) {
      expect(CF_OPERATIONS[adminOpKey]?.requiredOAuthScopes).toEqual(["workers-scripts.admin"]);
    }

    for (const mutatingOpKey of [
      "POST /accounts/{account_id}/workers/scripts/{script_name}/subdomain",
      "PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets",
      "DELETE /accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
      "DELETE /accounts/{account_id}/workers/scripts/{script_name}",
      "DELETE /accounts/{account_id}/workers/workers/{worker_id}",
    ]) {
      const outcome = CF_OPERATIONS[mutatingOpKey]?.executionOutcome;
      expect(outcome?.claimBeforeApply).toBe(true);
      expect(outcome?.retry5xx).toBe(false);
      expect(outcome?.unknownOnPostDispatchTransportError).toBe(true);
      expect(outcome?.outcomeUnknownHttpStatuses).toEqual([408]);
      expect(outcome?.retryableHttpStatuses).toEqual([401, 429]);
    }
  });

  it("computes per-destination fullReplace projections strictly and enforces verifiedSpecOmissions", () => {
    const omittedObjSchema = {
      type: "object",
      properties: { max: { type: "integer" } },
      additionalProperties: false,
    };
    const fullProps = { shared: { type: "string" }, omitted_on_a: omittedObjSchema, managed: { type: "string" } };
    const openApi = {
      openapi: "3.0.3",
      info: { title: "Synthetic Full-Replace API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items/{id}/settings": {
          get: {
            operationId: "items_get_settings",
            parameters: ITEM_PATH_PARAMS,
            responses: jsonOkResponse({ type: "object", properties: { result: { type: "object", properties: fullProps } } }),
          },
        },
        "/accounts/{account_id}/items/{id}/upload-a": {
          post: {
            operationId: "items_upload_a",
            parameters: ITEM_PATH_PARAMS,
            requestBody: jsonRequestBody({ type: "object", properties: { shared: { type: "string" }, managed: { type: "string" } } }),
            responses: { "200": { description: "OK" } },
          },
        },
        "/accounts/{account_id}/items/{id}/upload-b": {
          post: {
            operationId: "items_upload_b",
            parameters: ITEM_PATH_PARAMS,
            requestBody: jsonRequestBody({ type: "object", properties: fullProps }),
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };

    // Without verifiedSpecOmissions or ignoredReadFields, an unmodeled non-readOnly read field fails compilation.
    expect(() =>
      compileWithForge(openApi, makePerDestOverlay(), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/omitted_on_a.*is not marked readOnly and is absent from destination/);

    // With explicit ignoredReadFields, upload-a documents ignoring omitted_on_a while upload-b auto-carries it.
    const strictCatalog = compileWithForge(
      openApi,
      makePerDestOverlay(undefined, {
        omitted_on_a: "Confirmed upload-a ignores omitted_on_a.",
      }),
      {
        forgePackageVersion: "0.4.0-test",
      },
    );
    expect(
      strictCatalog.operations["POST /accounts/{account_id}/items/{id}/upload-a"]?.stateMapping
        ?.fullReplaceProjection?.autoCarryFields,
    ).toEqual(["shared"]);
    expect(
      strictCatalog.operations["POST /accounts/{account_id}/items/{id}/upload-a"]?.stateMapping
        ?.fullReplaceProjection?.ignoredReadFields,
    ).toEqual(["omitted_on_a"]);
    expect(
      strictCatalog.operations["POST /accounts/{account_id}/items/{id}/upload-a"]?.stateMapping
        ?.fullReplaceProjection?.documentedIgnoredReadFields,
    ).toEqual({
      omitted_on_a: "Confirmed upload-a ignores omitted_on_a.",
    });
    expect(
      strictCatalog.operations["POST /accounts/{account_id}/items/{id}/upload-b"]?.stateMapping
        ?.fullReplaceProjection?.autoCarryFields,
    ).toEqual(["omitted_on_a", "shared"]);

    // Redundant ignoredReadFields entry for a field already writable on upload-a must fail closed.
    expect(() =>
      compileWithForge(
        openApi,
        makePerDestOverlay(undefined, {
          omitted_on_a: "Confirmed upload-a ignores omitted_on_a.",
          shared: "redundant",
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/already writable in destination/);

    // With explicit verifiedSpecOmissions, upload-a carries omitted_on_a and borrows fieldRules from upload-b.
    const documentedCatalog = compileWithForge(
      openApi,
      makePerDestOverlay({
        omitted_on_a: {
          reason: "Confirmed accepted by live upload-a endpoint.",
          schemaFromWriteOperation: "POST /accounts/{account_id}/items/{id}/upload-b",
        },
      }),
      { forgePackageVersion: "0.4.0-test" },
    );
    const projA =
      documentedCatalog.operations["POST /accounts/{account_id}/items/{id}/upload-a"]?.stateMapping
        ?.fullReplaceProjection;
    expect(projA?.autoCarryFields).toEqual(["omitted_on_a", "shared"]);
    expect(projA?.fieldRules.omitted_on_a).toEqual({
      omitEmptyObject: true,
      allowedSubkeys: ["max"],
    });
    expect(projA?.verifiedSpecOmissions).toEqual({
      omitted_on_a: "Confirmed accepted by live upload-a endpoint.",
    });

    // Redundant override for a field already present on upload-a must fail closed.
    expect(() =>
      compileWithForge(openApi, makePerDestOverlay({ shared: { reason: "redundant" } }), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/already declared in destination/);
  });

  it("preserves indeterminate access on HTTP 429 and 5xx even when body carries recognized error codes", () => {
    const accountId = "0123456789abcdef0123456789abcdef";
    const workerSlice = CF_SLICES["worker-script"]!;

    // HTTP 429 + code 9109 must stay rate_limited + retryable + observerIndeterminate: true.
    const rateLimited9109 = classifyCloudflareUpstreamError({
      status: 429,
      method: "GET",
      path: `/accounts/${accountId}/workers/scripts/edge/settings`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: { success: false, errors: [{ code: 9109, message: "throttled with 9109" }] },
      retryAfterHeader: "12",
    });
    expect(rateLimited9109.kind).toBe("rate_limited");
    expect(rateLimited9109.retryable).toBe(true);
    expect(rateLimited9109.observerIndeterminate).toBe(true);
    expect(rateLimited9109.retryAfterSeconds).toBe(12);

    // HTTP 503 + code 6003 must stay upstream_transient + retryable + observerIndeterminate: true.
    const transient6003 = classifyCloudflareUpstreamError({
      status: 503,
      method: "GET",
      path: `/accounts/${accountId}/workers/scripts/edge/settings`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: { success: false, errors: [{ code: 6003, message: "transient 503 with 6003" }] },
    });
    expect(transient6003.kind).toBe("upstream_transient");
    expect(transient6003.retryable).toBe(true);
    expect(transient6003.observerIndeterminate).toBe(true);

    // HTTP 500 + slice error code 10023 must also stay upstream_transient + observerIndeterminate: true.
    const transient10023 = classifyCloudflareUpstreamError({
      status: 500,
      method: "GET",
      path: `/accounts/${accountId}/workers/scripts/edge/settings`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: { success: false, errors: [{ code: 10023, message: "internal error" }] },
    });
    expect(transient10023.kind).toBe("upstream_transient");
    expect(transient10023.retryable).toBe(true);
    expect(transient10023.observerIndeterminate).toBe(true);

    // Non-transient HTTP 403 + code 9109 still classifies deterministically as missing_permission.
    const denied9109 = classifyCloudflareUpstreamError({
      status: 403,
      method: "GET",
      path: `/accounts/${accountId}/workers/scripts/edge/settings`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: { success: false, errors: [{ code: 9109, message: "unauthorized" }] },
    });
    expect(denied9109.kind).toBe("missing_permission");
    expect(denied9109.observerIndeterminate).toBe(false);
  });

  it("gates telemetry query persistence dynamically on dry: true and preserves scalar model aliases in dtsSignature", () => {
    const queryOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/observability/telemetry/query"];
    expect(queryOp).toBeDefined();
    expect(queryOp.access).toBe("dynamic");
    expect(queryOp.quirks?.dynamicEvaluator).toBe("observability-telemetry-query");

    const dryRead = evaluateCompiledOperationPolicy(
      queryOp,
      { dry: true },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(dryRead.effectiveAccess).toBe("read");
    expect(dryRead.autoApprovable).toBe(true);
    expect(dryRead.delivery).toBe("continue-with-simulation");

    const omittedDry = evaluateCompiledOperationPolicy(queryOp, {}, CLOUDFLARE_DYNAMIC_EVALUATORS);
    expect(omittedDry.effectiveAccess).toBe("write");
    expect(omittedDry.actionKind?.tag).toBe("observability.telemetry_query.save");
    expect(omittedDry.autoApprovable).toBe(false);
    expect(omittedDry.delivery).toBe("await-decision");

    const explicitSave = evaluateCompiledOperationPolicy(
      queryOp,
      { dry: false },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(explicitSave.effectiveAccess).toBe("write");
    expect(explicitSave.actionKind?.tag).toBe("observability.telemetry_query.save");
    expect(explicitSave.autoApprovable).toBe(false);
    expect(explicitSave.delivery).toBe("await-decision");

    expect(
      CF_OPERATIONS[
        "DELETE /accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}"
      ]?.dtsSignature,
    ).toBe(
      "deleteSecret(params: { secret_name: string; url_encoded?: boolean }): Promise<unknown>",
    );
    expect(
      CF_OPERATIONS[
        "GET /accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}"
      ]?.dtsSignature,
    ).toBe("getVersion(params: { version_id: string }): Promise<unknown>");
  });

  it("rejects incompatible read/write OpenAPI field types in fullReplace autoCarryFields", () => {
    const overlay: GatekeeperOverlayDocument = {
      overlay: "read-write-type-check",
      slices: {
        items: makeTestSlice("items", {
          dualScope: { oauthScopes: ["items:write"], apiTokenGroups: ["Items Write"] },
        }),
      },
      operations: {
        [`GET ${DEFAULT_ITEM_SETTINGS_PATH}`]: makeTestReadOp({ methodName: "getSettings" }),
        [`POST ${DEFAULT_ITEM_UPLOAD_PATH}`]: makeUploadOp("upload", "items.upload", "Upload", {
          readOperation: `GET ${DEFAULT_ITEM_SETTINGS_PATH}`,
          managedFields: [],
        }),
      },
    };

    expect(() =>
      compileWithForge(makeIncompatibleOpenApi({ type: "integer" }), overlay, {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/has incompatible read\/write OpenAPI schemas/);

    expect(() =>
      compileWithForge(
        makeIncompatibleOpenApi({ type: "string", enum: ["standard", "unbound"] }),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/has incompatible read\/write OpenAPI schemas/);
  });

  it("evaluates top-level JSON upload runtime settings and omits unvalidated text from reasons", () => {
    const jsonUploadOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"];
    expect(jsonUploadOp).toBeDefined();

    const cacheEnabled = evaluateCompiledOperationPolicy(jsonUploadOp, {
      keepBindings: true,
      previewsEnabledKnown: true,
      previewsEnabled: false,
      cache_options: { enabled: true },
    });
    expect(cacheEnabled.autoApprovable).toBe(false);
    expect(cacheEnabled.delivery).toBe("await-decision");
    expect(cacheEnabled.escalationReason).toContain("changes cache_options");

    const topLevelLimits = evaluateCompiledOperationPolicy(jsonUploadOp, {
      keepBindings: true,
      previewsEnabledKnown: true,
      previewsEnabled: false,
      limits: { cpu_ms: 50 },
    });
    expect(topLevelLimits.autoApprovable).toBe(false);
    expect(topLevelLimits.escalationReason).toContain("changes limits");

    const exportsReconciliation = evaluateCompiledOperationPolicy(jsonUploadOp, {
      keepBindings: true,
      previewsEnabledKnown: true,
      previewsEnabled: false,
      exports_reconciliation: { delete_missing: true },
    });
    expect(exportsReconciliation.autoApprovable).toBe(false);
    expect(exportsReconciliation.delivery).toBe("await-decision");
    expect(exportsReconciliation.policyHints.effect).toBe("destructive");

    const untrustedPayload = evaluateCompiledOperationPolicy(jsonUploadOp, {
      keepBindings: true,
      previewsEnabledKnown: true,
      previewsEnabled: false,
      usage_model: "SECRET_PROMPT_INJECTION_MODEL",
      compatibility_date: "not-a-date-SECRET_PAYLOAD",
      settings: {
        SECRET_KEY_NAME: "secret-value",
      },
      unmodeledDroppedKeys: ["limits", "SECRET_DROPPED_KEY"],
    });
    expect(untrustedPayload.autoApprovable).toBe(false);
    expect(untrustedPayload.escalationReason).toContain("changes usage_model");
    expect(untrustedPayload.escalationReason).toContain("changes compatibility_date");
    expect(untrustedPayload.escalationReason).toContain(
      "changes 1 unrecognized runtime setting(s)",
    );
    expect(untrustedPayload.escalationReason).toContain(
      "may drop non-round-trippable live Worker settings",
    );
    expect(untrustedPayload.escalationReason).not.toContain("limits");
    expect(untrustedPayload.escalationReason).not.toContain("SECRET_PROMPT_INJECTION_MODEL");
    expect(untrustedPayload.escalationReason).not.toContain("SECRET_PAYLOAD");
    expect(untrustedPayload.escalationReason).not.toContain("SECRET_KEY_NAME");
    expect(untrustedPayload.escalationReason).not.toContain("SECRET_DROPPED_KEY");

    const validatedFields = evaluateCompiledOperationPolicy(jsonUploadOp, {
      keepBindings: true,
      previewsEnabledKnown: true,
      previewsEnabled: false,
      usage_model: "standard",
      compatibility_date: "2026-03-01",
    });
    expect(validatedFields.autoApprovable).toBe(false);
    expect(validatedFields.escalationReason).toContain("changes usage_model (standard)");
    expect(validatedFields.escalationReason).toContain("changes compatibility_date (2026-03-01)");
  });

  it("keeps worker-observability subresourceFragments to account only and classifies HTTP 408 without code as indeterminate", () => {
    expect(CF_SLICES["worker-observability"]?.subresourceFragments).toEqual([
      { name: "account", param: "account_id" },
    ]);

    const timeoutErr = classifyCloudflareUpstreamError({
      status: 408,
      method: "POST",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/observability/telemetry/keys",
      slice: CF_SLICES["worker-observability"],
      body: { success: false, errors: [] },
    });
    expect(timeoutErr.kind).toBe("upstream_transient");
    expect(timeoutErr.action).toBe("retry_later");
    expect(timeoutErr.retryable).toBe(true);
    expect(timeoutErr.observerIndeterminate).toBe(true);

    // HTTP 408 with a mapped auth/permission error code still classifies as transient + indeterminate on reads.
    const timeoutWithCodeErr = classifyCloudflareUpstreamError({
      status: 408,
      method: "POST",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/observability/telemetry/query",
      slice: CF_SLICES["worker-observability"],
      body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
      executionOutcome: null,
    });
    expect(timeoutWithCodeErr.kind).toBe("upstream_transient");
    expect(timeoutWithCodeErr.retryable).toBe(true);
    expect(timeoutWithCodeErr.observerIndeterminate).toBe(true);

    // Without executionOutcome: null, dynamic telemetry/query fails closed as unknown outcome on 408.
    const dynamicQueryTimeoutErr = classifyCloudflareUpstreamError({
      status: 408,
      method: "POST",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/observability/telemetry/query",
      slice: CF_SLICES["worker-observability"],
      body: { success: false, errors: [] },
    });
    expect(dynamicQueryTimeoutErr.kind).toBe("unknown");
    expect(dynamicQueryTimeoutErr.action).toBe("verify_state");
    expect(dynamicQueryTimeoutErr.retryable).toBe(false);
    expect(dynamicQueryTimeoutErr.observerIndeterminate).toBe(true);
  });

  it("escalates raw keep_bindings, omitted keepBindings, and arbitrary top-level runtime keys; uses operation-specific config variant and fails closed on invalid actionTagOverride", () => {
    const jsonUploadOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"];
    const multipartUploadOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"];
    expect(jsonUploadOp).toBeDefined();
    expect(multipartUploadOp).toBeDefined();

    // Omitting verified keepBindings: true fails closed even without explicit bindings.
    const omittedKeep = evaluateCompiledOperationPolicy(jsonUploadOp, {
      previewsEnabledKnown: true,
      previewsEnabled: false,
    });
    expect(omittedKeep.autoApprovable).toBe(false);
    expect(omittedKeep.actionKind?.tag).toBe("worker.resource.version.create_config");
    expect(omittedKeep.escalationReason).toContain("omits verified keepBindings: true");

    // Raw OpenAPI keep_bindings parameter escalates even if keepBindings: true is present.
    const rawKeepBindings = evaluateCompiledOperationPolicy(multipartUploadOp, {
      keepBindings: true,
      keep_bindings: ["KV"],
      previewsEnabledKnown: true,
      previewsEnabled: false,
    });
    expect(rawKeepBindings.autoApprovable).toBe(false);
    expect(rawKeepBindings.actionKind?.tag).toBe("worker.version.upload_config");
    expect(rawKeepBindings.escalationReason).toContain("raw keep_bindings");

    // Top-level runtime keys outside legacy TOP_LEVEL_RUNTIME_SETTINGS (e.g. migration_tag, unknown future field) escalate.
    const topLevelMigrationTag = evaluateCompiledOperationPolicy(jsonUploadOp, {
      keepBindings: true,
      previewsEnabledKnown: true,
      previewsEnabled: false,
      migration_tag: "v2",
    });
    expect(topLevelMigrationTag.autoApprovable).toBe(false);
    expect(topLevelMigrationTag.actionKind?.tag).toBe("worker.resource.version.create_config");
    expect(topLevelMigrationTag.escalationReason).toContain("changes migration_tag");

    const topLevelUnmodeled = evaluateCompiledOperationPolicy(jsonUploadOp, {
      keepBindings: true,
      previewsEnabledKnown: true,
      previewsEnabled: false,
      future_runtime_flag: { secret: "DO_NOT_ECHO" },
    });
    expect(topLevelUnmodeled.autoApprovable).toBe(false);
    expect(topLevelUnmodeled.escalationReason).toContain("unrecognized runtime setting");
    expect(topLevelUnmodeled.escalationReason).not.toContain("DO_NOT_ECHO");

    // Dynamic telemetry query operation declares fail-closed executionOutcome.
    const telemetryQueryOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/observability/telemetry/query"];
    expect(telemetryQueryOp?.executionOutcome?.claimBeforeApply).toBe(true);
    expect(telemetryQueryOp?.executionOutcome?.outcomeUnknownHttpStatuses).toContain(408);
    expect(telemetryQueryOp?.executionOutcome?.unknownOnPostDispatchTransportError).toBe(true);

    // Invalid actionTagOverride not compiled on operation fails closed instead of silently falling back.
    const invalidOverride = evaluateOperationPolicy(
      CF_ACTIONS,
      jsonUploadOp,
      { keepBindings: true, previewsEnabledKnown: true, previewsEnabled: false },
      {
        "worker-version-upload": () => ({
          actionTagOverride: "worker.version.upload_config",
          reason: "bad override tag for this operation",
        }),
      },
    );
    expect(invalidOverride.autoApprovable).toBe(false);
    expect(invalidOverride.delivery).toBe("await-decision");
    expect(invalidOverride.escalationReason).toContain("not compiled on operation");
  });
  it("detects drift between policy.config.ts and cf-catalog.ts", async () => {
    const { overlaySha256 } = await loadPolicyConfig();
    expect(FORGE_PROVENANCE.overlaySha256).toBe(overlaySha256);
    for (const sliceId of Object.keys(CF_SLICES)) {
      expect(getCloudflareSliceRemediation(sliceId)).toBeDefined();
      expect(CLOUDFLARE_SLICE_REMEDIATION[sliceId]).toBeDefined();
    }
  });
  it("keeps custom CF_OPENAPI_SPEC URLs, statusText, and response bodies out of compiler diagnostics", async () => {
    expect(resolveProvenanceOpenApiUrl(PINNED_OPENAPI_SHA256)).toBe(PINNED_OPENAPI_URL);
    expect(resolveProvenanceOpenApiUrl("0".repeat(64))).toBeUndefined();
    expect(formatOpenApiSourceForError(PINNED_OPENAPI_URL)).toBe(PINNED_OPENAPI_URL);
    expect(
      formatOpenApiSourceForError("https://internal.example.com/openapi.json?token=super-secret"),
    ).toBe("configured OpenAPI URL");
    expect(formatOpenApiSourceForError("/tmp/local-openapi.json")).toBe("/tmp/local-openapi.json");

    // Non-2xx fetch error must emit only the HTTP status code, omitting remote statusText and URL secrets.
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("<html>secret-body-token</html>", {
        status: 502,
        statusText: "Bad Gateway secret-status-token",
      })) as typeof fetch;
    try {
      let downloadErr = "";
      try {
        await loadOpenApiRaw("https://internal.example.com/openapi.json?token=super-secret");
      } catch (err) {
        downloadErr = err instanceof Error ? err.message : String(err);
      }
      expect(downloadErr).toBe(
        "Failed to download OpenAPI spec from configured OpenAPI URL: HTTP 502",
      );
      expect(downloadErr).not.toContain("secret-status-token");
      expect(downloadErr).not.toContain("super-secret");
    } finally {
      globalThis.fetch = origFetch;
    }

    // Invalid JSON response must not leak upstream body snippets via JSON.parse error messages.
    let parseErr = "";
    try {
      parseOpenApiDocument(
        Buffer.from("<html>Login token=top-secret-body</html>", "utf8"),
        "https://internal.example.com/openapi.json?token=super-secret",
      );
    } catch (err) {
      parseErr = err instanceof Error ? err.message : String(err);
    }
    expect(parseErr).toBe(
      "Failed to parse OpenAPI spec from configured OpenAPI URL as valid JSON.",
    );
    expect(parseErr).not.toContain("top-secret-body");
    expect(parseErr).not.toContain("super-secret");
  });
  it("treats empty x-forge-require-confirmation as confirmation floor and blocks read short-circuits", () => {
    const overlay = makePerDestOverlay();
    const openApiWithEmptyConfirm = {
      openapi: "3.0.3",
      info: { title: "Confirm Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items/{id}/settings": {
          get: {
            operationId: "getItemSettings",
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: { managed: { type: "string" } },
                    },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/items/{id}/upload-a": {
          post: {
            operationId: "uploadA",
            "x-forge-require-confirmation": "",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { managed: { type: "string" } },
                  },
                },
              },
            },
            responses: { "200": { description: "ok" } },
          },
        },
        "/accounts/{account_id}/items/{id}/upload-b": {
          post: {
            operationId: "uploadB",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { managed: { type: "string" } },
                  },
                },
              },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const compiled = compileWithForge(openApiWithEmptyConfirm, overlay, {
      forgePackageVersion: "0.4.0",
      openApiSha256: "a".repeat(64),
      overlaySha256: "b".repeat(64),
    });
    const action = compiled.actions["items.upload_a"];
    expect(action?.forgeRequiresConfirmation).toBe(true);
    expect(action?.autoApprovable).toBe(false);
    expect(action?.clampedByForgeConfirmation).toBe(true);
    expect(
      compiled.operations["POST /accounts/{account_id}/items/{id}/upload-a"]?.confirmation,
    ).toBe("");

    // Upstream confirmation on a read operation must fail compilation.
    const readConfirmSpec = structuredClone(openApiWithEmptyConfirm);
    (
      readConfirmSpec.paths["/accounts/{account_id}/items/{id}/settings"].get as Record<
        string,
        unknown
      >
    )["x-forge-require-confirmation"] = "Confirm read";
    expect(() =>
      compileWithForge(readConfirmSpec, overlay, {
        forgePackageVersion: "0.4.0",
        openApiSha256: "a".repeat(64),
        overlaySha256: "b".repeat(64),
      }),
    ).toThrow(
      /declares upstream x-forge-require-confirmation and cannot be classified as access="read"/,
    );

    // Dynamic operation with confirmation must not short-circuit to read when evaluator resolves read.
    const dynamicOp = {
      ...compiled.operations["POST /accounts/{account_id}/items/{id}/upload-a"]!,
      access: "dynamic" as const,
      confirmation: "",
      quirks: { dynamicEvaluator: "dyn-read" },
    };
    const dynamicDecision = evaluateOperationPolicy(
      compiled.actions,
      dynamicOp,
      {},
      {
        "dyn-read": () => ({ resolvedAccess: "read" }),
      },
    );
    expect(dynamicDecision.effectiveAccess).toBe("write");
    expect(dynamicDecision.autoApprovable).toBe(false);
    expect(dynamicDecision.delivery).toBe("await-decision");
    expect(dynamicDecision.escalationReason).toContain("cannot short-circuit as a read");
  });
  it("enforces writeOnlyRedaction on Forge-sensitive write request fields with full field paths (1396-B1, 1396-P2-2)", () => {
    const scriptUpload =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"];
    const workerUpload =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"];
    expect(scriptUpload?.writeOnlyRedaction?.redactInApprovalCard).toBe(true);
    expect(scriptUpload?.writeOnlyRedaction?.redactInLogsAndErrors).toBe(true);
    expect(scriptUpload?.writeOnlyRedaction?.neverReadBack).toBe(true);
    expect(scriptUpload?.writeOnlyRedaction?.fields).toEqual(
      expect.arrayContaining([
        "metadata.assets.jwt",
        "metadata.bindings[].key_base64",
        "metadata.bindings[].key_jwk",
        "metadata.bindings[].text",
      ]),
    );
    expect(scriptUpload?.sensitiveFields).toContain("metadata.assets.jwt");

    expect(workerUpload?.writeOnlyRedaction?.redactInApprovalCard).toBe(true);
    expect(workerUpload?.writeOnlyRedaction?.redactInLogsAndErrors).toBe(true);
    expect(workerUpload?.writeOnlyRedaction?.neverReadBack).toBe(true);
    expect(workerUpload?.writeOnlyRedaction?.fields).toEqual(
      expect.arrayContaining([
        "assets.jwt",
        "bindings[].key_base64",
        "bindings[].key_jwk",
        "bindings[].text",
      ]),
    );
    expect(workerUpload?.sensitiveFields).toContain("assets.jwt");

    const openApi: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Sensitive Write Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items/{id}": {
          post: {
            operationId: "postSensitiveItem",
            requestBody: jsonRequestBody({
              type: "object",
              properties: {
                token: { type: "string", "x-forge-sensitive": true },
                metadata: {
                  type: "object",
                  properties: {
                    assets: {
                      type: "object",
                      properties: { jwt: { type: "string", "x-forge-sensitive": true } },
                    },
                  },
                },
              },
            }),
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };
    const baseOp = makeTestWriteOp({
      family: "Test",
      slice: "s",
      methodName: "postSensitiveItem",
      semantics: { access: "write", dataExposure: "none" },
      actionKind: { tag: "test.item.post", label: "Post item" },
    });
    const baseOverlay: GatekeeperOverlayDocument = {
      overlay: "sensitive-write-test",
      slices: {
        s: makeTestSlice("s", { boundParams: ["account_id"], observerStrategy: "account-probe" }),
      },
      operations: { "POST /accounts/{account_id}/items/{id}": baseOp },
    };

    const compileWithRedaction = (
      doc: RawOpenApiDocument,
      opKey: string,
      op: GatekeeperOverlayDocument["operations"][string],
      fields?: readonly string[],
    ) =>
      compileWithForge(
        doc,
        {
          ...baseOverlay,
          operations: {
            [opKey]: fields
              ? {
                  ...op,
                  writeOnlyRedaction: {
                    fields,
                    redactedFormat: "length-only",
                    redactInApprovalCard: true,
                    redactInLogsAndErrors: true,
                    neverReadBack: true,
                  },
                }
              : op,
          },
        },
        TEST_FORGE_COMPILE_OPTIONS,
      );

    const itemOpKey = "POST /accounts/{account_id}/items/{id}";
    expect(() => compileWithRedaction(openApi, itemOpKey, baseOp)).toThrow(
      /accepts Forge-sensitive request fields \(metadata\.assets\.jwt, token\) and must declare writeOnlyRedaction/,
    );
    // A bare leaf name ("jwt") must NOT satisfy nested path "metadata.assets.jwt".
    expect(() => compileWithRedaction(openApi, itemOpKey, baseOp, ["token", "jwt"])).toThrow(
      /must cover Forge-sensitive request field "metadata\.assets\.jwt"/,
    );
    const compiled = compileWithRedaction(openApi, itemOpKey, baseOp, ["token", "metadata.assets.jwt"]);
    expect(compiled.operations[itemOpKey]?.writeOnlyRedaction?.fields).toEqual(["token", "metadata.assets.jwt"]);
    // Covering a parent prefix ("metadata.assets") also covers "metadata.assets.jwt".
    const prefixCompiled = compileWithRedaction(openApi, itemOpKey, baseOp, ["token", "metadata.assets"]);
    expect(prefixCompiled.operations[itemOpKey]?.writeOnlyRedaction?.fields).toEqual(["token", "metadata.assets"]);
    // Thread #8: whitespace-padded fields must fail compile-time validation (never silently trimmed)
    expect(() => compileWithRedaction(openApi, itemOpKey, baseOp, [" token", "metadata.assets.jwt"])).toThrow(
      /must not have leading or trailing whitespace/,
    );

    // Thread #9: read-only operations with sensitive request parameters/bodies must also declare writeOnlyRedaction
    const sensitiveReadOpenApi: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Sensitive Read Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/lookup": {
          get: {
            operationId: "lookupWithSecretHeader",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "x_api_secret", in: "query", required: true, schema: { type: "string", "x-forge-sensitive": true } },
            ],
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };
    expect(() =>
      compileWithRedaction(
        sensitiveReadOpenApi,
        "GET /accounts/{account_id}/lookup",
        makeTestReadOp({
          slice: "s",
          family: "Test",
          methodName: "lookupWithSecretHeader",
          semantics: { access: "read", dataExposure: "metadata" },
        }),
      ),
    ).toThrow(/accepts Forge-sensitive request fields \(x_api_secret\) and must declare writeOnlyRedaction/);

    // Thread #10: literal dotted wire property ("auth.token") requires bracket quoting ["auth.token"]
    const dottedKeyOpenApi: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Dotted Key Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/dotted": {
          post: {
            operationId: "postDottedSecret",
            requestBody: jsonRequestBody({
              type: "object",
              properties: { "auth.token": { type: "string", "x-forge-sensitive": true } },
            }),
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };
    const dottedKey = "POST /accounts/{account_id}/dotted";
    const dottedOp = { ...baseOp, methodName: "postDottedSecret" };
    expect(() => compileWithRedaction(dottedKeyOpenApi, dottedKey, dottedOp, ["auth.token"])).toThrow(
      /must cover Forge-sensitive request field "\["auth\.token"\]"/,
    );
    const dottedCompiled = compileWithRedaction(dottedKeyOpenApi, dottedKey, dottedOp, ['["auth.token"]']);
    expect(dottedCompiled.operations[dottedKey]?.writeOnlyRedaction?.fields).toEqual(['["auth.token"]']);

    // Thread #19: sensitive items inside request arrays, maps, and root scalar/array bodies are detected
    const arrayAndScalarOpenApi: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Sensitive Array/Scalar Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/tokens": {
          put: {
            operationId: "putTokenArray",
            requestBody: jsonRequestBody({
              type: "object",
              properties: { tokens: { type: "array", items: { type: "string", "x-forge-sensitive": true } } },
            }),
            responses: { "200": { description: "OK" } },
          },
        },
        "/accounts/{account_id}/raw-secret": {
          put: {
            operationId: "putRawScalarSecret",
            requestBody: jsonRequestBody({ type: "string", "x-forge-sensitive": true }),
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };
    const tokensKey = "PUT /accounts/{account_id}/tokens";
    const tokensOp = { ...baseOp, methodName: "putTokenArray" };
    expect(() => compileWithRedaction(arrayAndScalarOpenApi, tokensKey, tokensOp)).toThrow(
      /accepts Forge-sensitive request fields \(tokens\[\]\) and must declare writeOnlyRedaction/,
    );
    const arrayCompiled = compileWithRedaction(arrayAndScalarOpenApi, tokensKey, tokensOp, ["tokens[]"]);
    expect(arrayCompiled.operations[tokensKey]?.writeOnlyRedaction?.fields).toEqual(["tokens[]"]);
    expect(() =>
      compileWithRedaction(arrayAndScalarOpenApi, "PUT /accounts/{account_id}/raw-secret", {
        ...baseOp,
        methodName: "putRawScalarSecret",
      }),
    ).toThrow(/Forge-sensitive request shape "<root>" that writeOnlyRedaction field paths cannot cover/);
  });

  it("fails closed when liveRuntimeKnown is not true before full-replace upload auto-approval (1396-B2)", () => {
    for (const opKey of [
      "POST /accounts/{account_id}/workers/scripts/{script_name}/versions",
      "POST /accounts/{account_id}/workers/workers/{worker_id}/versions",
    ]) {
      const op = CF_OPERATIONS[opKey];
      expect(op).toBeDefined();
      const unverified = evaluateCompiledOperationPolicy(
        op,
        {
          keepBindings: true,
          liveRuntimeKnown: false,
          previewsEnabledKnown: true,
          previewsEnabled: false,
        },
        CLOUDFLARE_DYNAMIC_EVALUATORS,
      );
      expect(unverified.autoApprovable).toBe(false);
      expect(unverified.escalationReason).toContain("liveRuntimeKnown is not true");

      const omitted = evaluateCompiledOperationPolicy(
        op,
        {
          keepBindings: true,
          previewsEnabledKnown: true,
          previewsEnabled: false,
        },
        CLOUDFLARE_DYNAMIC_EVALUATORS,
      );
      expect(omitted.autoApprovable).toBe(false);
      expect(omitted.escalationReason).toContain("liveRuntimeKnown is not true");
    }
  });

  it("escalates force: true Worker deletions to account blastRadius and force_delete actionKind (1396-B4)", () => {
    for (const [opKey, expectedForceTag, expectedBaseTag] of [
      [
        "DELETE /accounts/{account_id}/workers/scripts/{script_name}",
        "worker.script.force_delete",
        "worker.script.delete",
      ],
      [
        "DELETE /accounts/{account_id}/workers/workers/{worker_id}",
        "worker.resource.force_delete",
        "worker.resource.delete",
      ],
    ] as const) {
      const op = CF_OPERATIONS[opKey];
      expect(op).toBeDefined();

      const regular = evaluateCompiledOperationPolicy(op, {}, CLOUDFLARE_DYNAMIC_EVALUATORS);
      expect(regular.actionKind?.tag).toBe(expectedBaseTag);
      expect(regular.policyHints.blastRadius).toBe("resource");
      expect(regular.autoApprovable).toBe(false);

      const forced = evaluateCompiledOperationPolicy(
        op,
        { force: true },
        CLOUDFLARE_DYNAMIC_EVALUATORS,
      );
      expect(forced.actionKind?.tag).toBe(expectedForceTag);
      expect(forced.policyHints.blastRadius).toBe("account");
      expect(forced.policyHints.effect).toBe("destructive");
      expect(forced.policyHints.reversibility).toBe("irreversible");
      expect(forced.autoApprovable).toBe(false);
      expect(forced.delivery).toBe("await-decision");
      expect(forced.escalationReason).toContain("Forced deletion");
    }
  });

  it("escalates uploads that clear or change runtime settings by omission in clearedRuntimeKeys (1396-P2-1)", () => {
    for (const opKey of [
      "POST /accounts/{account_id}/workers/scripts/{script_name}/versions",
      "POST /accounts/{account_id}/workers/workers/{worker_id}/versions",
    ]) {
      const op = CF_OPERATIONS[opKey];
      expect(op).toBeDefined();

      // Clearing placement by omitting it from the payload while live diff lists it in clearedRuntimeKeys.
      const clearedByOmission = evaluateCompiledOperationPolicy(
        op,
        {
          keepBindings: true,
          liveRuntimeKnown: true,
          previewsEnabledKnown: true,
          previewsEnabled: false,
          runtimeChangedKeys: ["placement"],
          clearedRuntimeKeys: ["placement"],
        },
        CLOUDFLARE_DYNAMIC_EVALUATORS,
      );
      expect(clearedByOmission.autoApprovable).toBe(false);
      expect(clearedByOmission.escalationReason).toContain("clears placement");

      // Clearing usage_model by omission must also escalate costImpact: "metered".
      const clearedUsageModel = evaluateCompiledOperationPolicy(
        op,
        {
          keepBindings: true,
          liveRuntimeKnown: true,
          previewsEnabledKnown: true,
          previewsEnabled: false,
          clearedRuntimeKeys: ["usage_model"],
        },
        CLOUDFLARE_DYNAMIC_EVALUATORS,
      );
      expect(clearedUsageModel.autoApprovable).toBe(false);
      expect(clearedUsageModel.policyHints.costImpact).toBe("metered");
      expect(clearedUsageModel.escalationReason).toContain("clears usage_model");

      // Changing cache_options via effectiveRuntimeSettings without top-level payload key must force await-decision.
      const inheritedCacheZone = evaluateCompiledOperationPolicy(
        op,
        {
          keepBindings: true,
          liveRuntimeKnown: true,
          previewsEnabledKnown: true,
          previewsEnabled: false,
          runtimeChangedKeys: ["cache_options"],
          effectiveRuntimeSettings: { cache_options: { enabled: true } },
        },
        CLOUDFLARE_DYNAMIC_EVALUATORS,
      );
      expect(inheritedCacheZone.autoApprovable).toBe(false);
      expect(inheritedCacheZone.delivery).toBe("await-decision");
      expect(inheritedCacheZone.escalationReason).toContain("changes cache_options");

      // Clearing an unrecognized runtime key by omission fails closed.
      const clearedUnrecognized = evaluateCompiledOperationPolicy(
        op,
        {
          keepBindings: true,
          liveRuntimeKnown: true,
          previewsEnabledKnown: true,
          previewsEnabled: false,
          clearedRuntimeKeys: ["future_runtime_flag"],
        },
        CLOUDFLARE_DYNAMIC_EVALUATORS,
      );
      expect(clearedUnrecognized.autoApprovable).toBe(false);
      expect(clearedUnrecognized.escalationReason).toContain(
        "clears 1 unrecognized runtime setting(s)",
      );
    }
  });

  it("enforces confinement.modePolicies.allowedViews on multi-view operations (1396-P5-1)", () => {
    const viewOpenApi = {
      openapi: "3.0.3",
      info: { title: "Multi-view Telemetry", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/telemetry/query": {
          post: {
            operationId: "telemetry_query",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      view: {
                        type: "string",
                        enum: ["events", "calculations", "traces", "trace-summaries", "agents"],
                      },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };
    const makeOverlay = (
      modePolicies: GatekeeperOverlayDocument["operations"][string]["confinement"] extends infer C
        ? C extends { readonly modePolicies?: infer M }
          ? M
          : never
        : never,
    ): GatekeeperOverlayDocument => ({
      overlay: "view-confinement",
      slices: {
        obs: {
          id: "obs",
          title: "Obs",
          boundParams: ["account_id"],
          subresourceFragments: [{ name: "account", param: "account_id" }],
          observerStrategy: "account-or-role-check",
        },
      },
      operations: {
        "POST /accounts/{account_id}/telemetry/query": {
          family: "Obs",
          slice: "obs",
          methodName: "query",
          semantics: { access: "read", dataExposure: "metadata" },
          confinement: {
            scopeField: "$metadata.service",
            boundParam: "worker_name",
            tokenScopeCoarserThanBoundResource: true,
            filterUnreliable: false,
            postFilter: {
              rowField: "$metadata.service",
              logEvent: "obs.scope_filter.ignored",
            },
            redactFilterErrors: true,
            modePolicies,
          },
        },
      },
    });

    // Missing allowedViews on a multi-view OpenAPI operation must fail closed.
    expect(() =>
      compileWithForge(viewOpenApi, makeOverlay({ traces: "reject-when-scoped" }), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/must declare confinement\.modePolicies\.allowedViews/);

    // Unknown view in allowedViews must fail.
    expect(() =>
      compileWithForge(
        viewOpenApi,
        makeOverlay({ allowedViews: ["events", "nonexistent"], traces: "reject-when-scoped" }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/unknown view "nonexistent"/);

    // Contradictory traces allow + reject-when-scoped must fail.
    expect(() =>
      compileWithForge(
        viewOpenApi,
        makeOverlay({ allowedViews: ["events", "traces"], traces: "reject-when-scoped" }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/cannot include "traces" when traces="reject-when-scoped"/);

    // Explicit safe subset succeeds.
    const compiled = compileWithForge(
      viewOpenApi,
      makeOverlay({
        allowedViews: ["events", "calculations"],
        traces: "reject-when-scoped",
      }),
      { forgePackageVersion: "0.4.0-test" },
    );
    expect(
      compiled.operations["POST /accounts/{account_id}/telemetry/query"]?.confinement?.modePolicies
        ?.allowedViews,
    ).toEqual(["events", "calculations"]);
  });

  it("validates overlay grants and requiredOAuthScopes against OpenAPI x-forge-oauth-scopes (1396-P6-1)", () => {
    const makeDoc = (readScopes?: string[], writeScopes?: string[]) => ({
      openapi: "3.0.3",
      info: { title: "OAuth Scope Check", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items/{id}": {
          get: {
            operationId: "get_item",
            ...(readScopes !== undefined ? { "x-forge-oauth-scopes": readScopes } : {}),
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "OK" } },
          },
          put: {
            operationId: "put_item",
            ...(writeScopes !== undefined ? { "x-forge-oauth-scopes": writeScopes } : {}),
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "OK" } },
          },
        },
      },
    });
    const makeOverlay = (requiredOAuthScopes?: string[]): GatekeeperOverlayDocument => ({
      overlay: "oauth-scope-check",
      slices: {
        s: {
          id: "s",
          title: "S",
          boundParams: ["account_id"],
          dualScope: {
            oauthAnyOf: [
              ["workers-scripts.metadata_read", "workers-scripts.edit"],
              ["workers-scripts.metadata_read", "workers-scripts.edit", "workers-scripts.admin"],
            ],
            apiTokenGroups: ["Workers Scripts Edit"],
          },
          observerStrategy: "account-probe",
          lifecycle: {
            urlOrigin: "https://dash.cloudflare.com",
            urlPattern: "https://dash.cloudflare.com/{account_id}/items/{id}",
            urlTemplate: "/{account_id}/items/{id}",
            urlParams: [
              { name: "account_id", pattern: "^[a-f0-9]{32}$" },
              { name: "id", pattern: "^[a-z0-9-]+$" },
            ],
            baselineOAuthScopes: ["workers-scripts.metadata_read", "workers-scripts.edit"],
            incrementalGrant: {
              id: "worker-admin",
              grantPattern: "https://dash.cloudflare.com/{account_id}/admin",
              scopes: ["workers-scripts.admin"],
              pollMs: 1500,
              waitMs: 180000,
            },
            creatable: false,
          },
        },
      },
      operations: {
        "GET /accounts/{account_id}/items/{id}": makeTestReadOp({
          family: "Test",
          slice: "s",
          methodName: "getItem",
        }),
        "PUT /accounts/{account_id}/items/{id}": makeTestWriteOp({
          family: "Test",
          slice: "s",
          methodName: "putItem",
          ...(requiredOAuthScopes ? { requiredOAuthScopes } : {}),
          actionKind: { tag: "test.item.put", label: "Put item" },
          delivery: "continue-with-simulation",
        }),
      },
    });

    // Spec scope outside slice grants -> reject even with step-up requiredOAuthScopes.
    expect(() =>
      compileWithForge(
        makeDoc(["workers-scripts.metadata_read"], ["r2.admin"]),
        makeOverlay(["workers-scripts.admin"]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/do not satisfy OpenAPI x-forge-oauth-scopes/);

    // Overlay requiredOAuthScopes outside slice grants -> reject.
    expect(() =>
      compileWithForge(
        makeDoc(["workers-scripts.metadata_read"], ["r2.admin"]),
        makeOverlay(["r2.admin"]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/outside slice "s" configured OAuth grants/);

    // Baseline operation missing required scope -> reject.
    expect(() =>
      compileWithForge(
        makeDoc(["workers-scripts.admin"], ["workers-scripts.admin"]),
        makeOverlay(["workers-scripts.admin"]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/cannot be satisfied by slice "s" baseline OAuth scopes/);

    // Satisfied by baseline + step-up -> succeeds.
    expect(() =>
      compileWithForge(
        makeDoc(
          ["workers-scripts.metadata_read"],
          ["workers-scripts.write", "workers-scripts.admin"],
        ),
        makeOverlay(["workers-scripts.admin"]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).not.toThrow();
  });

  it("marks authentication_failed responses observerIndeterminate while keeping permission denials definitive (1396-P6-3)", () => {
    const expired6003 = classifyWorkerError({ status: 403, code: 6003, message: "Invalid request headers" });
    expect(expired6003.kind).toBe("authentication_failed");
    expect(expired6003.action).toBe("reconnect_token");
    expect(expired6003.observerIndeterminate).toBe(true);

    const auth401Code10000 = classifyWorkerError({ status: 401, code: 10000, message: "Authentication error" });
    expect(auth401Code10000.kind).toBe("authentication_failed");
    expect(auth401Code10000.action).toBe("reconnect_token");
    expect(auth401Code10000.observerIndeterminate).toBe(true);

    const auth401Fallback = classifyWorkerError({ status: 401 });
    expect(auth401Fallback.kind).toBe("authentication_failed");
    expect(auth401Fallback.observerIndeterminate).toBe(true);

    const permDenied9109 = classifyWorkerError({ status: 403, code: 9109, message: "Unauthorized" });
    expect(permDenied9109.kind).toBe("missing_permission");
    expect(permDenied9109.observerIndeterminate).toBe(false);
  });

  it("rejects explicit 5xx in retryableHttpStatuses when retry5xx is false (1396-P7-1)", () => {
    const openApi: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "create_item",
            parameters: ACCOUNT_PATH_PARAMS,
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const overlay: GatekeeperOverlayDocument = {
      overlay: "retry5xx-check",
      slices: {
        s: makeTestSlice("s", { boundParams: ["account_id"], observerStrategy: "account-probe" }),
      },
      operations: {
        "POST /accounts/{account_id}/items": makeTestWriteOp({
          family: "Test",
          slice: "s",
          methodName: "createItem",
          actionKind: { tag: "test.item.create", label: "Create item" },
          executionOutcome: {
            claimBeforeApply: true,
            retry5xx: false,
            retryableHttpStatuses: [429, 503],
            outcomeUnknownHttpStatuses: [408, 500, 502, 504],
            unknownOnPostDispatchTransportError: true,
            preDispatchRetryableStatuses: [401, 408, 429],
            timeoutMs: 30000,
          },
        }),
      },
    };
    expect(() => compileWithForge(openApi, overlay, TEST_FORGE_COMPILE_OPTIONS)).toThrow(
      /retryableHttpStatuses cannot include 5xx status\(es\) \[503\] when retry5xx=false/,
    );

    type OutcomeSpec = NonNullable<
      GatekeeperOverlayDocument["operations"][string]["executionOutcome"]
    >;
    const baseOutcome: OutcomeSpec = {
      claimBeforeApply: true,
      retry5xx: false,
      retryableHttpStatuses: [429],
      outcomeUnknownHttpStatuses: [408],
      unknownOnPostDispatchTransportError: true,
      preDispatchRetryableStatuses: [401, 408, 429],
      timeoutMs: 30000,
    };
    const expectBadOutcome = (patch: Partial<OutcomeSpec>, errorPattern: RegExp) =>
      expect(() =>
        compileWithForge(
          openApi,
          {
            ...overlay,
            overlay: "outcome-contract-check",
            operations: {
              "POST /accounts/{account_id}/items": makeTestWriteOp({
                family: "Test",
                slice: "s",
                methodName: "createItem",
                actionKind: { tag: "test.item.create", label: "Create item" },
                executionOutcome: { ...baseOutcome, ...patch },
              }),
            },
          },
          TEST_FORGE_COMPILE_OPTIONS,
        ),
      ).toThrow(errorPattern);

    expectBadOutcome(
      { claimBeforeApply: false },
      /can report ActionOutcomeUnknownError and must set claimBeforeApply=true/,
    );
    expectBadOutcome({ retryableHttpStatuses: [200, 429] }, /cannot include 2xx status/);
    expectBadOutcome({ retry5xx: true }, /cannot set retry5xx=true unless idempotent=true/);
    expectBadOutcome(
      { unknownOnPostDispatchTransportError: false },
      /cannot set unknownOnPostDispatchTransportError=false unless idempotent=true/,
    );
    expectBadOutcome(
      { retryableHttpStatuses: [408, 429], outcomeUnknownHttpStatuses: [] },
      /cannot include 408 in retryableHttpStatuses unless idempotent=true/,
    );
  });

  it("sanitizes rejected fetch errors in loadOpenApiRaw without leaking URL credentials", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      throw new TypeError(`Failed to parse URL from ${String(url)}`);
    }) as typeof fetch;
    try {
      let caught = "";
      try {
        await loadOpenApiRaw(
          "https://user:top-secret-pass@internal.example.com/openapi.json?token=query-secret-val",
        );
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      expect(caught).toBe(
        "Failed to download OpenAPI spec from configured OpenAPI URL: network or URL error",
      );
      expect(caught).not.toContain("top-secret-pass");
      expect(caught).not.toContain("query-secret-val");
      expect(caught).not.toContain("internal.example.com");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("marks outcome-unknown mutation statuses non-retryable and directs callers to verify upstream state", () => {
    const workersSlice = CF_SLICES["workers-deploy"]!;
    const createTimeout = classifyCloudflareUpstreamError({
      status: 408,
      method: "POST",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/workers",
      slice: workersSlice,
      boundValues: { account_id: "0123456789abcdef0123456789abcdef" },
    });
    expect(createTimeout.kind).toBe("unknown");
    expect(createTimeout.action).toBe("verify_state");
    expect(createTimeout.retryable).toBe(false);
    expect(createTimeout.observerIndeterminate).toBe(true);
    expect(createTimeout.summary).toMatch(/outcome unknown/i);
    expect(createTimeout.steps.join(" ")).toMatch(/inspect the live/i);
    expect(createTimeout.steps.join(" ")).toMatch(/do not automatically retry/i);

    const create502 = classifyCloudflareUpstreamError({
      status: 502,
      method: "POST",
      path: "/accounts/{account_id}/workers/workers",
      slice: workersSlice,
    });
    expect(create502.kind).toBe("unknown");
    expect(create502.action).toBe("verify_state");
    expect(create502.retryable).toBe(false);

    // Pre-dispatch 429 on the same mutation remains retryable
    const create429 = classifyCloudflareUpstreamError({
      status: 429,
      method: "POST",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/workers",
      slice: workersSlice,
    });
    expect(create429.kind).toBe("rate_limited");
    expect(create429.action).toBe("retry_later");
    expect(create429.retryable).toBe(true);

    // Read 408 remains transient and retryable
    const read408 = classifyCloudflareUpstreamError({
      status: 408,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge/settings",
      slice: workersSlice,
    });
    expect(read408.kind).toBe("upstream_transient");
    expect(read408.action).toBe("retry_later");
    expect(read408.retryable).toBe(true);
  });

  it("redacts remote OpenAPI compiler diagnostics so downloaded response values never leak (1396-P9-1)", () => {
    const overlay: GatekeeperOverlayDocument = {
      overlay: "remote-redaction-test",
      slices: {
        s: {
          id: "s",
          title: "S",
          boundParams: ["account_id"],
          dualScope: { oauthScopes: ["workers-scripts:edit"], apiTokenGroups: ["Workers Edit"] },
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Test",
          slice: "s",
          methodName: "listItems",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    };
    const badDoc = {
      openapi: "UNTRUSTED_BODY_VALUE_DO_NOT_LEAK_42",
      info: { title: "Bad", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };
    let remoteErr = "";
    try {
      compileMetadataFromDocument({
        openApiDoc: badDoc,
        overlayDoc: overlay,
        openApiSource: "https://internal.example.com/openapi.json?token=secret-token",
        openApiSha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        overlaySha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        forgePackageVersion: "0.4.0-test",
      });
    } catch (err) {
      remoteErr = err instanceof Error ? err.message : String(err);
    }
    expect(remoteErr).toContain("configured OpenAPI URL");
    expect(remoteErr).toContain("abcdef012345");
    expect(remoteErr).not.toContain("UNTRUSTED_BODY_VALUE_DO_NOT_LEAK_42");
    expect(remoteErr).not.toContain("secret-token");
    expect(remoteErr).not.toContain("internal.example.com");

    // Local file path preserves the detailed Forge diagnostic
    let localErr = "";
    try {
      compileMetadataFromDocument({
        openApiDoc: badDoc,
        overlayDoc: overlay,
        openApiSource: "/tmp/local-openapi.json",
        openApiSha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        overlaySha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        forgePackageVersion: "0.4.0-test",
      });
    } catch (err) {
      localErr = err instanceof Error ? err.message : String(err);
    }
    expect(localErr).toContain("UNTRUSTED_BODY_VALUE_DO_NOT_LEAK_42");
  });

  it("treats exact permission codes 9109 and 10023 on HTTP 401 as missing_permission while keeping generic 401 indeterminate", () => {
    const auth401With10023 = classifyWorkerError({ status: 401, code: 10023, message: "Authentication error" });
    expect(auth401With10023.kind).toBe("missing_permission");
    expect(auth401With10023.action).toBe("reconnect_token");
    expect(auth401With10023.observerIndeterminate).toBe(false);
    expect(auth401With10023.codes).toEqual([10023]);

    const auth401With9109 = classifyWorkerError({ status: 401, code: 9109, message: "Unauthorized" });
    expect(auth401With9109.kind).toBe("missing_permission");
    expect(auth401With9109.observerIndeterminate).toBe(false);
    expect(auth401With9109.codes).toEqual([9109]);

    const generic401 = classifyWorkerError({ status: 401, code: 10000, message: "Authentication error" });
    expect(generic401.kind).toBe("authentication_failed");
    expect(generic401.observerIndeterminate).toBe(true);
    expect(generic401.codes).toEqual([10000]);

    const perm403With10023 = classifyWorkerError({ status: 403, code: 10023, message: "Forbidden" });
    expect(perm403With10023.kind).toBe("missing_permission");
    expect(perm403With10023.observerIndeterminate).toBe(false);
    expect(perm403With10023.matchedCode).toBe(10023);

    const rateLimited401 = classifyWorkerError({ status: 401, code: 971, message: "Rate limited" });
    expect(rateLimited401.kind).toBe("rate_limited");
    expect(rateLimited401.retryable).toBe(true);
    expect(rateLimited401.observerIndeterminate).toBe(true);
  });

  it("rejects non-ASCII wire field names instead of lossily mutating them during catalog rendering", () => {
    const nonAsciiSchema = {
      type: "object",
      properties: { regin: { type: "string" }, "regi\u00f3n": { type: "string" } },
    };
    const spec: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Non-ASCII Wire Field Test", version: "1.0.0" },
      paths: {
        [DEFAULT_ITEM_SETTINGS_PATH]: {
          get: {
            operationId: "getItemSettings",
            summary: "Reads item settings \u2014 safe prose",
            responses: jsonOkResponse(nonAsciiSchema),
          },
        },
        [DEFAULT_ITEM_UPLOAD_PATH]: {
          post: {
            operationId: "uploadItem",
            requestBody: jsonRequestBody(nonAsciiSchema),
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "1.0.0",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
    });

    expect(() => compileWithForge(spec, overlay, TEST_FORGE_COMPILE_OPTIONS)).toThrow(
      /unsupported non-ASCII characters/i,
    );
  });

  it("escalates unmodeled upload settings even when liveRuntimeKnown is true and change lists are empty (1396-P14-1)", () => {
    for (const uploadOp of UPLOAD_OPS) {
      for (const patch of [
        { future_feature_flag: { enabled: true } },
        { settings: { future_nested_setting: "on" } },
        { effectiveRuntimeSettings: { future_effective_setting: "on" } },
      ]) {
        const res = evalUpload(patch, uploadOp);
        expect(res.autoApprovable).toBe(false);
        expect(res.escalationReason).toContain("unrecognized runtime setting");
      }
    }
  });

  it("requires verified static-asset preservation before auto-approving worker-version-upload (1396-P17-1)", () => {
    const noAssetFlags = { keep_assets: undefined, liveAssetsKnown: undefined, hasLiveAssets: undefined };
    const unverifiedAssets = evalUpload(noAssetFlags);
    expect(unverifiedAssets.autoApprovable).toBe(false);
    expect(unverifiedAssets.actionKind?.tag).toBe("worker.version.upload_config");
    expect(unverifiedAssets.escalationReason).toContain("static assets preservation");

    const explicitDrop = evalUpload({ ...noAssetFlags, keep_assets: false });
    expect(explicitDrop.autoApprovable).toBe(false);
    expect(explicitDrop.escalationReason).toContain("drops inherited static assets");

    const knownAssetsWithoutKeep = evalUpload({ keep_assets: undefined, liveAssetsKnown: true, hasLiveAssets: true });
    expect(knownAssetsWithoutKeep.autoApprovable).toBe(false);
    expect(knownAssetsWithoutKeep.escalationReason).toContain("omits keep_assets: true");

    const badKeepAssets = evalUpload({ ...noAssetFlags, keep_assets: "true" });
    expect(badKeepAssets.autoApprovable).toBe(false);
    expect(badKeepAssets.escalationReason).toContain("non-boolean keep_assets");

    expect(evalUpload({ keep_assets: undefined, liveAssetsKnown: true, hasLiveAssets: false }).autoApprovable).toBe(true);
    expect(evalUpload({ keep_assets: true, liveAssetsKnown: true, hasLiveAssets: true }).autoApprovable).toBe(true);
  });

  it("escalates unreadable write fields like containers even when liveRuntimeKnown is true and runtimeChangedKeys is empty (1396-P18-1)", () => {
    expect(UPLOAD_WORKER_OP).toBeDefined();
    expect(
      UPLOAD_WORKER_OP.stateMapping?.fullReplaceProjection?.unreadableWriteFields,
    ).toContain("containers");
    const res = evalUpload(
      { previewsEnabledKnown: undefined, containers: [{ class_name: "Container" }] },
      UPLOAD_WORKER_OP,
    );
    expect(res.autoApprovable).toBe(false);
    expect(res.delivery).toBe("await-decision");
    expect(res.policyHints.effect).toBe("modify");
    expect(res.escalationReason).toContain("changes containers");
  });

  it("escalates version uploads that set a preview alias via top-level alias or annotations['workers/alias']", () => {
    const byField = evalUpload({ alias: "staging" });
    expect(byField.autoApprovable).toBe(false);
    expect(byField.escalationReason).toContain("sets preview alias");

    const byAnnotation = evalUpload({ annotations: { "workers/alias": "canary" } });
    expect(byAnnotation.autoApprovable).toBe(false);
    expect(byAnnotation.escalationReason).toContain("sets preview alias");
  });
});

describe("policy.config.ts pure-data guard, shorthand resolution, and --scaffold", () => {
  it("rejects functions, getters, class instances, non-finite numbers, and POLICY_TODO sentinels", () => {
    expect(() => assertPurePolicyData({ ok: true, count: 1, items: ["a", null] })).not.toThrow();
    expect(() => assertPurePolicyData({ fn: () => true })).toThrow(/must be pure data/);
    expect(() =>
      assertPurePolicyData(
        Object.defineProperty({}, "computed", {
          enumerable: true,
          get: () => "dynamic",
        }),
      ),
    ).toThrow(/accessor property/);
    expect(() => assertPurePolicyData({ created: new Date() })).toThrow(/plain objects/);
    expect(() => assertPurePolicyData({ limit: Number.NaN })).toThrow(/finite number/);
    expect(() => assertPurePolicyData({ label: POLICY_TODO })).toThrow(/unfilled POLICY_TODO/);
    expect(() => assertPurePolicyData({ label: `prefix-${POLICY_TODO}` })).toThrow(
      /unfilled POLICY_TODO/,
    );
  });

  it("derives slice id from map key and rejects mismatched declared slice.id", () => {
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        "example-slice": {
          title: "Example Slice",
          parent: "account",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
          lifecycle: {
            urlOrigin: "https://dash.cloudflare.com",
            urlPattern: "https://dash.cloudflare.com/:accountId/example",
            urlTemplate: "/{accountId}/example",
            urlParams: [{ name: "accountId", pattern: "^[a-f0-9]{32}$" }],
            baselineOAuthScopes: ["example.read"],
            creatable: false,
          },
        },
      },
      operations: {},
    });

    const resolved = resolvePolicySlices(policy.slices);
    const slice = resolved["example-slice"]!;
    expect(slice.id).toBe("example-slice");
    expect(slice.lifecycle?.urlOrigin).toBe("https://dash.cloudflare.com");

    expect(() =>
      resolvePolicySlices({
        "mismatch-key": {
          ...policy.slices["example-slice"]!,
          id: "other-id",
        },
      }),
    ).toThrow(/does not match declared slice.id/);
  });

  it("scaffolds fail-closed POLICY_TODO blanks for new operations while preserving existing ones", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Scaffold Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "list_items",
            summary: "List items",
            parameters: ACCOUNT_PATH_PARAMS,
            responses: jsonOkResponse({
              type: "object",
              properties: {
                id: { type: "string" },
                api_key: { type: "string", "x-forge-sensitive": true },
              },
            }),
          },
          post: {
            operationId: "create_item",
            summary: "Create item",
            parameters: ACCOUNT_PATH_PARAMS,
            requestBody: jsonRequestBody({
              type: "object",
              properties: {
                name: { type: "string" },
                secret_token: { type: "string", "x-forge-sensitive": true },
              },
            }),
            responses: jsonOkResponse({ type: "object", properties: { id: { type: "string" } } }),
          },
        },
      },
    };

    const existing: GatekeeperOverlayDocument = {
      overlay: "1.0.0",
      slices: { "item-slice": makeTestSlice("item-slice") },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Items",
          slice: "item-slice",
          methodName: "listItems",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    };

    const blanks = scaffoldPolicyBlanks(
      doc,
      ["GET /accounts/{account_id}/items", "POST /accounts/{account_id}/items"],
      existing,
    );
    expect(blanks).toHaveLength(1);
    const postBlank = blanks[0]!;
    expect(postBlank.key).toBe("POST /accounts/{account_id}/items");
    expect(postBlank.sensitiveRequestFields).toEqual(["secret_token"]);
    expect(postBlank.policy.slice).toBe(POLICY_TODO);
    expect(postBlank.policy.autoApprovable).toBe(false);
    expect(postBlank.policy.delivery).toBe("await-decision");
    expect(postBlank.policy.executionOutcome).toEqual(NON_IDEMPOTENT_WRITE_OUTCOME);
    expect(postBlank.policy.writeOnlyRedaction).toEqual({
      fields: ["secret_token"],
      redactedFormat: "length-only",
      redactInApprovalCard: true,
      redactInLogsAndErrors: true,
      neverReadBack: true,
    });
    // #1452.3: mutating operations never scaffold responseProjection (only read/dynamic ops accept it)
    const mutatingSensitiveRespDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Mutating Sensitive Response", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/secrets": {
          get: {
            operationId: "getSecrets",
            parameters: ACCOUNT_PATH_PARAMS,
            responses: jsonOkResponse({ type: "object", properties: { raw_key: { type: "string", "x-forge-sensitive": true } } }),
          },
          post: {
            operationId: "createSecret",
            parameters: ACCOUNT_PATH_PARAMS,
            responses: jsonOkResponse({ type: "object", properties: { raw_key: { type: "string", "x-forge-sensitive": true } } }),
          },
        },
      },
    };
    const [getSecretBlank, postSecretBlank] = scaffoldPolicyBlanks(
      mutatingSensitiveRespDoc,
      ["GET /accounts/{account_id}/secrets", "POST /accounts/{account_id}/secrets"],
      existing,
    );
    expect(getSecretBlank?.policy.responseProjection).toEqual({ omitFields: ["raw_key"] });
    expect(postSecretBlank?.policy.responseProjection).toBeUndefined();

    // Compiling a policy that still contains a scaffolded POLICY_TODO blank must fail closed.
    const withUnfilledBlank: GatekeeperOverlayDocument = {
      ...existing,
      operations: {
        ...existing.operations,
        [postBlank.key]: postBlank.policy as unknown as GatekeeperOverlayDocument["operations"][string],
      },
    };
    expect(() => compileWithForge(doc, withUnfilledBlank, TEST_FORGE_COMPILE_OPTIONS)).toThrow(
      /unfilled POLICY_TODO/,
    );
  });

  it("derives OpenAPI client allowlist directly from policy.config.ts and validates platformClientOperations", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Allowlist test", version: "1.0.0" },
      paths: {
        "/accounts": {
          get: {
            operationId: "accounts-list",
            responses: jsonOkResponse({ type: "array", items: { type: "string" } }),
          },
        },
        "/accounts/{account_id}/items": {
          get: {
            operationId: "items-list",
            parameters: ACCOUNT_PATH_PARAMS,
            responses: jsonOkResponse({ type: "array", items: { type: "string" } }),
          },
          post: {
            operationId: "items-create",
            parameters: ACCOUNT_PATH_PARAMS,
            requestBody: jsonRequestBody({ type: "object", properties: { name: { type: "string" } } }),
            responses: jsonOkResponse({ type: "object", properties: { id: { type: "string" } } }),
          },
        },
        "/accounts/{account_id}/items/{item_id}/blob": {
          get: {
            operationId: "items-download-blob",
            parameters: ACCOUNT_PATH_PARAMS,
            responses: { "200": { description: "OK", content: { "application/octet-stream": { schema: { type: "string" } } } } },
          },
        },
        "/accounts/{account_id}/telemetry/query": {
          post: {
            operationId: "telemetry-query",
            parameters: ACCOUNT_PATH_PARAMS,
            requestBody: jsonRequestBody({ type: "object", properties: { q: { type: "string" } } }),
            responses: jsonOkResponse({ type: "object", properties: { rows: { type: "array" } } }),
          },
        },
        "/accounts/{account_id}/hidden-op": {
          get: {
            operationId: "items-hidden",
            "x-forge-hidden": true,
            parameters: ACCOUNT_PATH_PARAMS,
            responses: jsonOkResponse({ type: "object", properties: {} }),
          },
        },
      },
    };

    const overlay: GatekeeperOverlayDocument = {
      overlay: "1.0.0",
      platformClientOperations: ["GET /accounts"],
      slices: { "item-slice": makeTestSlice("item-slice") },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Items",
          slice: "item-slice",
          methodName: "listItems",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/items": {
          family: "Items",
          slice: "item-slice",
          methodName: "createItem",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "items.create", label: "Create Item" },
          delivery: "await-decision",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "content",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
        "GET /accounts/{account_id}/items/{item_id}/blob": {
          family: "Items",
          slice: "item-slice",
          methodName: "downloadBlob",
          semantics: { access: "read", dataExposure: "content" },
          blobTransport: {
            direction: "download",
            mediaTypes: ["application/octet-stream"],
            maxBytes: 1024,
            timeoutMs: 5000,
          },
        },
        "POST /accounts/{account_id}/telemetry/query": {
          family: "Items",
          slice: "item-slice",
          methodName: "queryTelemetry",
          openapiClient: false,
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "GET /accounts/{account_id}/hidden-op": {
          family: "Items",
          slice: "item-slice",
          methodName: "getHidden",
          semantics: { access: "read", dataExposure: "metadata" },
          quirks: { allowHidden: true },
        },
      },
    };

    const derived = deriveOpenApiClientOperations(doc, overlay);
    expect(derived).toEqual([
      { operationId: "accounts-list", method: "GET", path: "/accounts" },
      { operationId: "items-create", method: "POST", path: "/accounts/{account_id}/items" },
      { operationId: "items-hidden", method: "GET", path: "/accounts/{account_id}/hidden-op", hidden: true },
      { operationId: "items-list", method: "GET", path: "/accounts/{account_id}/items" },
    ]);

    // Rejects mutating entries in platformClientOperations
    expect(() =>
      deriveOpenApiClientOperations(doc, {
        ...overlay,
        platformClientOperations: ["POST /accounts/{account_id}/items"],
      }),
    ).toThrow(/must be a read-only HTTP method/);

    // Rejects overlap between platformClientOperations and operations
    expect(() =>
      deriveOpenApiClientOperations(doc, {
        ...overlay,
        platformClientOperations: ["GET /accounts/{account_id}/items"],
      }),
    ).toThrow(/already declared in operations/);

    // Rejects missing OpenAPI paths in platformClientOperations
    expect(() =>
      deriveOpenApiClientOperations(doc, {
        ...overlay,
        platformClientOperations: ["GET /accounts/{account_id}/does-not-exist"],
      }),
    ).toThrow(/was not found in the OpenAPI document/);

    // Rejects x-forge-hidden entries in platformClientOperations
    const { "GET /accounts/{account_id}/hidden-op": _hiddenOp, ...opsWithoutHidden } = overlay.operations;
    expect(() =>
      deriveOpenApiClientOperations(doc, {
        ...overlay,
        platformClientOperations: ["GET /accounts/{account_id}/hidden-op"],
        operations: opsWithoutHidden,
      }),
    ).toThrow(/x-forge-hidden/);
  });

  it("prepareOpenApiForForge mirrors x-sensitive, ignores invalid hidden ops, repairs account_or_zone routes, and enforces x-fern-audiences", () => {
    expect(hasAccountOrZoneScope("/{account_or_zone}/{account_or_zone_id}/access/apps")).toBe(true);
    expect(hasAccountOrZoneScope("/accounts/{account_id}/workers/scripts")).toBe(false);
    expect(isOperationAllowedForGatekeeperAudience({})).toBe(true);
    expect(isOperationAllowedForGatekeeperAudience({ "x-fern-audiences": [] })).toBe(true);
    expect(isOperationAllowedForGatekeeperAudience({ "x-fern-audiences": ["sdk"] })).toBe(true);
    expect(isOperationAllowedForGatekeeperAudience({ "x-fern-audiences": ["terraform"] })).toBe(false);
    expect(isOperationAllowedForGatekeeperAudience({ "x-fern-audiences": "terraform" })).toBe(false);

    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Prep Test", version: "1.0.0" },
      components: {
        parameters: {
          broken_account_id: { name: "account_id", in: "path", required: true, schema: { type: "string" } },
        },
      },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "items-create",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      api_secret: { type: "string", "x-sensitive": true },
                      label: { type: "string" },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok" } },
          },
        },
        "/accounts/{account_id}/broken-hidden": {
          get: {
            operationId: "broken-hidden",
            "x-forge-hidden": true,
            responses: { "400": { description: "invalid" } },
          },
        },
        "/{account_or_zone}/{account_or_zone_id}/access/apps": {
          parameters: [
            { name: "account_or_zone", in: "path", required: true, schema: { type: "string" } },
            { $ref: "#/components/parameters/broken_account_id" },
          ],
          get: {
            "x-fern-sdk-group-name": "zero_trust.access.applications",
            "x-forge-hidden": true,
            responses: { "200": { description: "ok" } },
          },
        },
        "/accounts/{account_id}/terraform-only": {
          get: {
            operationId: "tf-only",
            "x-fern-audiences": ["terraform"],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };

    const prepared = prepareOpenApiForForge(doc);
    // 1. x-sensitive mirrored onto x-forge-sensitive without mutating original doc
    const postSchema = (
      ((prepared.paths?.["/accounts/{account_id}/items"] as Record<string, unknown>)?.post as Record<string, unknown>)
        ?.requestBody as Record<string, unknown>
    )?.content as Record<string, { schema: { properties: Record<string, Record<string, unknown>> } }>;
    expect(postSchema["application/json"].schema.properties.api_secret["x-forge-sensitive"]).toBe(true);
    const origPostSchema = (
      ((doc.paths?.["/accounts/{account_id}/items"] as Record<string, unknown>)?.post as Record<string, unknown>)
        ?.requestBody as Record<string, unknown>
    )?.content as Record<string, { schema: { properties: Record<string, Record<string, unknown>> } }>;
    expect(origPostSchema["application/json"].schema.properties.api_secret["x-forge-sensitive"]).toBeUndefined();

    // 2. Invalid hidden operation (no 2xx response) marked x-forge-skip
    const brokenHidden = (prepared.paths?.["/accounts/{account_id}/broken-hidden"] as Record<string, unknown>)
      ?.get as Record<string, unknown>;
    expect(brokenHidden["x-forge-skip"]).toBe(true);

    // 3. Dual-scoped account_or_zone route repaired: operationId synthesized, unhidden, parameter renamed
    const aozPath = prepared.paths?.["/{account_or_zone}/{account_or_zone_id}/access/apps"] as Record<string, unknown>;
    const aozParams = aozPath.parameters as Array<Record<string, unknown>>;
    expect(aozParams[1]?.name).toBe("account_or_zone_id");
    const aozGet = aozPath.get as Record<string, unknown>;
    expect(aozGet.operationId).toBe("get:/{account_or_zone}/{account_or_zone_id}/access/apps");
    expect(aozGet["x-forge-hidden"]).toBe(false);

    // 4. x-sensitive mirroring causes Forge compile-time writeOnlyRedaction check to enforce redaction
    const unredactedOverlay: GatekeeperOverlayDocument = {
      overlay: "x-sensitive-check",
      slices: { items: makeTestSlice("items") },
      operations: {
        "POST /accounts/{account_id}/items": makeTestWriteOp({
          methodName: "createItem",
          actionKind: { tag: "items.create", label: "Create item" },
        }),
      },
    };
    expect(() => compileWithForge(doc, unredactedOverlay, TEST_FORGE_COMPILE_OPTIONS)).toThrow(
      /api_secret/,
    );

    // 5. x-fern-audiences rejects non-SDK Terraform-only operations in overlay, platformClientOperations, and scaffold
    const tfOverlay: GatekeeperOverlayDocument = {
      overlay: "tf-audience-check",
      slices: { items: makeTestSlice("items") },
      operations: {
        "GET /accounts/{account_id}/terraform-only": {
          family: "Items",
          slice: "items",
          methodName: "getTfOnly",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    };
    expect(() => compileWithForge(doc, tfOverlay, TEST_FORGE_COMPILE_OPTIONS)).toThrow(
      /non-SDK x-fern-audiences/,
    );
    expect(() =>
      deriveOpenApiClientOperations(doc, {
        overlay: "tf-platform-check",
        platformClientOperations: ["GET /accounts/{account_id}/terraform-only"],
        slices: { items: makeTestSlice("items") },
        operations: {},
      }),
    ).toThrow(/non-SDK x-fern-audiences/);
    expect(() =>
      scaffoldPolicyBlanks(doc, ["GET /accounts/{account_id}/terraform-only"]),
    ).toThrow(/non-SDK x-fern-audiences/);
  });

  it("runs generate-openapi via Node and redacts remote diagnostics while keeping local diagnostics", () => {
    const overlay: GatekeeperOverlayDocument = {
      overlay: "1.0.0",
      slices: { test: makeTestSlice("test") },
      operations: {
        "GET /accounts/{account_id}/a": makeTestReadOp({ slice: "test", methodName: "getA" }),
        "GET /accounts/{account_id}/b": makeTestReadOp({ slice: "test", methodName: "getB" }),
      },
    };
    // Duplicate operationId in a remote spec must be redacted, while local spec keeps full detail
    const dupOpId = "UNTRUSTED_DUP_OP_ID_CANARY";
    const dupRaw = Buffer.from(
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Dup", version: "1.0.0" },
        paths: {
          "/accounts/{account_id}/a": { get: { operationId: dupOpId, responses: { "200": { description: "ok" } } } },
          "/accounts/{account_id}/b": { get: { operationId: dupOpId, responses: { "200": { description: "ok" } } } },
        },
      }),
      "utf8",
    );
    let remoteDeriveErr = "";
    try {
      runOpenApiGeneration({
        openApiSource: "https://internal.example.com/openapi.json?token=secret-tok",
        raw: dupRaw,
        actualSha: "a".repeat(64),
        overlayDoc: overlay,
      });
    } catch (err) {
      remoteDeriveErr = err instanceof Error ? err.message : String(err);
    }
    expect(remoteDeriveErr).toContain("configured OpenAPI URL");
    expect(remoteDeriveErr).not.toContain(dupOpId);
    expect(remoteDeriveErr).not.toContain("secret-tok");

    let localDeriveErr = "";
    try {
      runOpenApiGeneration({
        openApiSource: "/tmp/local-openapi.json",
        raw: dupRaw,
        actualSha: "a".repeat(64),
        overlayDoc: overlay,
      });
    } catch (err) {
      localDeriveErr = err instanceof Error ? err.message : String(err);
    }
    expect(localDeriveErr).toContain(dupOpId);

    // Valid spec invokes process.execPath with OPENAPI_SCHEMA_BIN, pipes stdio for remote, and redacts child failures
    const validRaw = Buffer.from(
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Ok", version: "1.0.0" },
        paths: {
          "/accounts/{account_id}/a": { get: { operationId: "opA", responses: { "200": { description: "ok" } } } },
          "/accounts/{account_id}/b": { get: { operationId: "opB", responses: { "200": { description: "ok" } } } },
        },
      }),
      "utf8",
    );
    const calls: Array<{ file: string; args: readonly string[]; stdio: unknown }> = [];
    const fakeExec = ((file: string, args: readonly string[], opts?: { stdio?: unknown }) => {
      calls.push({ file, args, stdio: opts?.stdio });
      return Buffer.alloc(0);
    }) as unknown as typeof import("node:child_process").execFileSync;
    runOpenApiGeneration({
      openApiSource: "/tmp/local-openapi.json",
      raw: validRaw,
      actualSha: "b".repeat(64),
      overlayDoc: overlay,
      execFile: fakeExec,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe(process.execPath);
    expect(calls[0]!.args[0]).toBe(OPENAPI_SCHEMA_BIN);
    expect(calls[0]!.stdio).toBe("inherit");

    const failingRemoteExec = ((file: string, args: readonly string[], opts?: { stdio?: unknown }) => {
      calls.push({ file, args, stdio: opts?.stdio });
      throw new Error("CHILD_STDERR_UNTRUSTED_CANARY");
    }) as unknown as typeof import("node:child_process").execFileSync;
    let remoteChildErr = "";
    try {
      runOpenApiGeneration({
        openApiSource: "https://internal.example.com/openapi.json?token=secret-tok",
        raw: validRaw,
        actualSha: "b".repeat(64),
        overlayDoc: overlay,
        execFile: failingRemoteExec,
      });
    } catch (err) {
      remoteChildErr = err instanceof Error ? err.message : String(err);
    }
    expect(calls[1]!.stdio).toBe("pipe");
    expect(remoteChildErr).toContain("configured OpenAPI URL");
    expect(remoteChildErr).not.toContain("CHILD_STDERR_UNTRUSTED_CANARY");
    expect(remoteChildErr).not.toContain("secret-tok");
  });

  it("parses X-RateLimit-Reset fallback when Retry-After is absent or invalid", () => {
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const resetEpoch = Math.floor(nowMs / 1000) + 45;
    expect(parseRateLimitResetSeconds(String(resetEpoch), nowMs)).toBe(45);
    expect(parseRateLimitResetSeconds(String(Math.floor(nowMs / 1000) - 5), nowMs)).toBeUndefined();
    expect(parseRateLimitResetSeconds("not-a-timestamp", nowMs)).toBeUndefined();

    // Retry-After takes precedence when valid
    expect(parseRetryAfterSeconds("12", String(resetEpoch))).toBe(12);
    // Falls back to X-RateLimit-Reset when Retry-After is missing or unparseable
    const futureEpoch = Math.floor(Date.now() / 1000) + 60;
    const fallback = parseRetryAfterSeconds(null, String(futureEpoch));
    expect(fallback).toBeGreaterThanOrEqual(58);
    expect(fallback).toBeLessThanOrEqual(61);
    const invalidRetryFallback = parseRetryAfterSeconds("garbage", String(futureEpoch));
    expect(invalidRetryFallback).toBeGreaterThanOrEqual(58);
    expect(invalidRetryFallback).toBeLessThanOrEqual(61);

    // classifyCloudflareUpstreamError propagates X-RateLimit-Reset on 429
    const classified = classifyCloudflareUpstreamError({
      status: 429,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge/settings",
      slice: CF_SLICES["worker-script"],
      body: { success: false, errors: [{ code: 971, message: "Rate limited" }] },
      retryAfterHeader: null,
      rateLimitResetHeader: String(futureEpoch),
    });
    expect(classified.kind).toBe("rate_limited");
    expect(classified.retryAfterSeconds).toBeGreaterThanOrEqual(58);
    expect(classified.retryAfterSeconds).toBeLessThanOrEqual(61);
  });

  it("enforces blobTransport direction against OpenAPI request and 2xx response media types", () => {
    const makeDownloadOpenApi = (withMultipartResponse: boolean): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "Blob Download Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/workers/scripts/{script_name}": {
          get: {
            operationId: "getScriptContent",
            "x-forge-group": "workers.scripts",
            "x-forge-method-name": "getContent",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "script_name", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "OK",
                content: withMultipartResponse
                  ? {
                      "application/javascript": { schema: { type: "string" } },
                      "multipart/form-data": { schema: { type: "string" } },
                    }
                  : {
                      "application/json": { schema: { type: "object" } },
                    },
              },
            },
          },
        },
      },
    });

    const baseOverlay = (blobTransport?: Record<string, unknown>) => ({
      overlay: "1.0.0" as const,
      slices: {
        "worker-script": {
          title: "Worker Script",
          boundParams: ["account_id", "script_name"],
          observerStrategy: "per-resource-probe" as const,
          subresourceFragments: [
            { name: "account", param: "account_id" },
            { name: "worker", param: "script_name" },
          ],
          remediation: {
            dashboardPath: "/{account_id}/workers",
            requiredPermissions: ["Workers Scripts Read"],
            errorCodes: {},
          },
        },
      },
      operations: {
        "GET /accounts/{account_id}/workers/scripts/{script_name}": {
          family: "Workers Deploy",
          slice: "worker-script",
          methodName: "downloadScript",
          semantics: { access: "read" as const, dataExposure: "content" as const },
          ...(blobTransport ? { blobTransport } : {}),
        },
      },
    });

    // Multipart 2xx response without responseCodec or blobTransport must fail closed.
    expect(() =>
      compileWithForge(makeDownloadOpenApi(true), baseOverlay() as never, {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/uses multipart\/binary response transport and must declare blobTransport with direction="download"/);

    const downloadBase = {
      direction: "download",
      maxBytes: 1024,
      timeoutMs: 30_000,
      download: { binaryMediaTypes: ["application/wasm"], binaryExtensions: [".wasm"] },
    };
    expect(() =>
      compileWithForge(
        makeDownloadOpenApi(true),
        baseOverlay(makeMultipartBlobTransport() as unknown as Record<string, unknown>) as never,
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/declares blobTransport\.direction="upload" but requires direction="download"/);

    expect(() =>
      compileWithForge(
        makeDownloadOpenApi(true),
        baseOverlay({ ...downloadBase, mediaTypes: ["application/javascript"] }) as never,
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/blobTransport\.mediaTypes must include "multipart\/form-data"/);

    const compiled = compileWithForge(
      makeDownloadOpenApi(true),
      baseOverlay({ ...downloadBase, mediaTypes: ["application/javascript", "multipart/form-data"] }) as never,
      TEST_FORGE_COMPILE_OPTIONS,
    );
    expect(
      compiled.operations["GET /accounts/{account_id}/workers/scripts/{script_name}"]?.blobTransport
        ?.direction,
    ).toBe("download");

    expect(() =>
      compileWithForge(
        makeDownloadOpenApi(false),
        baseOverlay({ ...downloadBase, mediaTypes: ["application/javascript"] }) as never,
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/neither its OpenAPI response media types nor semantics use multipart\/binary transport/);
  });

  it("enforces responseProjection.omitFields on Forge-sensitive read response fields", () => {
    const settingsOp = CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}/settings"];
    const versionOp = CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}"];
    expect(settingsOp?.responseProjection?.omitFields).toContain("result.bindings[].text");
    expect(versionOp?.responseProjection?.omitFields).toContain("result.resources.bindings[].text");

    const demoSlice = {
      id: "demo",
      title: "Demo",
      boundParams: ["account_id"],
      subresourceFragments: [{ name: "account", param: "account_id" }],
      observerStrategy: "account-or-role-check",
      remediation: { dashboardPath: "/{account_id}/demo", requiredPermissions: ["Demo:Read"], errorCodes: {} },
    };
    const compileDemo = (
      path: string,
      resultSchema: unknown,
      omitFields?: string[],
      opts?: { schemas?: Record<string, unknown>; status?: string; media?: string },
    ) =>
      compileWithForge(
        {
          openapi: "3.1.0",
          info: { title: "Demo", version: "1.0.0" },
          ...(opts?.schemas ? { components: { schemas: opts.schemas } } : {}),
          paths: {
            [path]: {
              get: {
                operationId: "demo_op",
                parameters: ACCOUNT_PATH_PARAMS,
                responses: {
                  [opts?.status ?? "200"]: {
                    description: "OK",
                    content: {
                      [opts?.media ?? "application/json"]: {
                        schema: { type: "object", properties: { result: resultSchema } },
                      },
                    },
                  },
                },
              },
            },
          },
        } as never,
        {
          overlayVersion: "1",
          vendor: "cloudflare",
          slices: { demo: demoSlice },
          operations: {
            [`GET ${path}`]: {
              family: "Demo",
              slice: "demo",
              methodName: "getDemo",
              semantics: { access: "read", dataExposure: "metadata" },
              ...(omitFields ? { responseProjection: { omitFields } } : {}),
            },
          },
        } as never,
        { openApiUrl: "synthetic" },
      ).operations[`GET ${path}`]?.responseProjection?.omitFields;

    const sens = { type: "string", "x-forge-sensitive": true };
    const secretPath = "/accounts/{account_id}/demo/secret-read";
    const secretResult = { type: "object", properties: { id: { type: "string" }, secret_value: sens } };
    expect(() => compileDemo(secretPath, secretResult)).toThrow(
      /exposes Forge-sensitive response fields.*secret_value.*must declare responseProjection\.omitFields/,
    );
    expect(compileDemo(secretPath, secretResult, ["result.secret_value"])).toEqual(["result.secret_value"]);
    // Non-existent terminal field and Object.prototype keys like toString must fail path validation.
    expect(() => compileDemo(secretPath, secretResult, ["result.secret_value", "result.does_not_exist"])).toThrow(
      /responseProjection\.omitFields references path "result\.does_not_exist" not found/,
    );
    expect(() => compileDemo(secretPath, secretResult, ["result.secret_value", "result.toString"])).toThrow(
      /responseProjection\.omitFields references path "result\.toString" not found/,
    );

    // OpenAPI response x-forge-sensitive inside additionalProperties and literal dotted keys.
    const mapPath = "/accounts/{account_id}/demo/map-read";
    const mapResult = {
      type: "object",
      properties: {
        env: { type: "object", additionalProperties: { type: "object", properties: { text: sens } } },
        "a.b": sens,
      },
    };
    expect(() => compileDemo(mapPath, mapResult)).toThrow(/result\.env\.\*\.text/);
    expect(() => compileDemo(mapPath, mapResult, ["result.env.*.text", "result.a.b"])).toThrow(
      /responseProjection\.omitFields references path "result\.a\.b" not found/,
    );
    expect(compileDemo(mapPath, mapResult, ["result"])).toEqual(["result"]);

    // Cyclic $ref schemas and OpenAPI 3.1 keywords fail closed on nested sensitive fields until omitted.
    const treePath = "/accounts/{account_id}/demo/tree";
    const treeSchemas = { Node: { type: "object", properties: { secret: sens, next: { $ref: "#/components/schemas/Node" } } } };
    expect(() => compileDemo(treePath, { $ref: "#/components/schemas/Node" }, undefined, { schemas: treeSchemas })).toThrow(/result\.next|result\.secret/);
    expect(() => compileDemo(treePath, { $ref: "#/components/schemas/Node" }, ["result.secret"], { schemas: treeSchemas })).toThrow(/result\.next/);
    expect(compileDemo(treePath, { $ref: "#/components/schemas/Node" }, ["result.secret", "result.next"], { schemas: treeSchemas })).toEqual(["result.next", "result.secret"]);

    const condSchema = JSON.parse('{"type":"object","if":{"properties":{"kind":{"const":"s"}}},"then":{"properties":{"secret":{"type":"string","x-forge-sensitive":true}}}}');
    const oas31Path = "/accounts/{account_id}/demo/oas31";
    const oas31Result = {
      type: "object",
      properties: {
        pat: { type: "object", patternProperties: { "^x-": sens } },
        tup: { type: "array", prefixItems: [{ type: "object", properties: { tok: sens } }] },
        cond: condSchema,
        dep: { type: "object", dependentSchemas: { flag: { properties: { key: sens } } } },
        uneval: { type: "object", unevaluatedProperties: sens },
      },
    };
    expect(() => compileDemo(oas31Path, oas31Result)).toThrow(/result\.pat\.\*|result\.tup\[\]\.tok|result\.cond\.secret|result\.dep\.key|result\.uneval\.\*/);
    const oas31Omits = ["result.cond.secret", "result.dep.key", "result.pat.*", "result.tup[].tok", "result.uneval.*"];
    expect(compileDemo(oas31Path, oas31Result, oas31Omits)).toEqual(oas31Omits);

    // Non-200 success (201, 2XX), +json media types, and default responses are checked symmetrically.
    const singleSecret = { type: "object", properties: { secret: sens } };
    for (const [status, media] of [["201", "application/json"], ["2XX", "application/vnd.api+json"], ["default", "application/json"]] as const) {
      expect(() => compileDemo(secretPath, singleSecret, undefined, { status, media })).toThrow(
        /result\.secret.*must declare responseProjection\.omitFields/,
      );
      expect(compileDemo(secretPath, singleSecret, ["result.secret"], { status, media })).toEqual(["result.secret"]);
    }
  });

  it("rejects mismatched nested array item types and object shapes in stateMapping auto-carry checks", () => {
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "nested-schema-compatibility",
      writeMethod: "POST",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      managedFields: [],
    });

    const mismatchedArrayOpenApi = makeSettingsReadWriteSpec({
      writeMethod: "post",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      readResultSchema: {
        type: "object",
        properties: {
          tags: { type: "array", items: { type: "number" } },
        },
      },
      writeSchema: {
        type: "object",
        properties: {
          tags: { type: "array", items: { type: "string" } },
        },
      },
    });
    expect(() =>
      compileWithForge(mismatchedArrayOpenApi, overlay, TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/field "tags" has incompatible read\/write OpenAPI schemas/i);

    const mismatchedObjectOpenApi = makeSettingsReadWriteSpec({
      writeMethod: "post",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      readResultSchema: {
        type: "object",
        properties: {
          tags: { type: "object", properties: { cpu_ms: { type: "string" } } },
        },
      },
      writeSchema: {
        type: "object",
        properties: {
          tags: { type: "object", properties: { cpu_ms: { type: "integer" } } },
        },
      },
    });
    expect(() =>
      compileWithForge(mismatchedObjectOpenApi, overlay, TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/field "tags" has incompatible read\/write OpenAPI schemas/i);
  });

  it("enforces x-sensitive on array items and covers recursive sensitive request branches", () => {
    const baseOp = makeTestWriteOp({
      family: "Test",
      slice: "s",
      methodName: "postSensitive",
      actionKind: { tag: "test.item.post", label: "Post item" },
      delivery: "continue-with-simulation",
    });
    const makeOverlay = (fields: readonly string[]): GatekeeperOverlayDocument => ({
      overlay: "sensitive-request-r2",
      slices: { s: makeTestSlice("s", { boundParams: ["account_id"], observerStrategy: "account-probe" }) },
      operations: {
        "POST /accounts/{account_id}/items": {
          ...baseOp,
          ...(fields.length > 0
            ? {
                writeOnlyRedaction: {
                  fields: [...fields],
                  redactedFormat: "length-only",
                  redactInApprovalCard: true,
                  redactInLogsAndErrors: true,
                  neverReadBack: true,
                },
              }
            : {}),
        },
      },
    });

    // Thread 2: raw OpenAPI walk must inspect normalized schema where x-sensitive is mirrored to x-forge-sensitive
    const xSensitiveArrayDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "x-sensitive Array Item", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "postSensitive",
            parameters: ACCOUNT_PATH_PARAMS,
            requestBody: jsonRequestBody({
              type: "object",
              properties: {
                entries: {
                  type: "array",
                  items: { type: "string", "x-sensitive": true },
                },
              },
            }),
            responses: jsonOkResponse(),
          },
        },
      },
    };
    expect(() =>
      compileWithForge(xSensitiveArrayDoc, makeOverlay([]), TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/entries\[\].*must declare writeOnlyRedaction/);
    expect(() =>
      compileWithForge(xSensitiveArrayDoc, makeOverlay(["entries[]"]), TEST_FORGE_COMPILE_OPTIONS),
    ).not.toThrow();

    // Thread 6: recursive sensitive request schema must require covering the recursive branch, not only top-level secret
    const recursiveReqDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Recursive Sensitive Request", version: "1.0.0" },
      components: {
        schemas: {
          SecretNode: {
            type: "object",
            properties: {
              secret: { type: "string", "x-sensitive": true },
              next: { $ref: "#/components/schemas/SecretNode" },
            },
          },
        },
      },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "postSensitive",
            parameters: ACCOUNT_PATH_PARAMS,
            requestBody: jsonRequestBody({ $ref: "#/components/schemas/SecretNode" }),
            responses: jsonOkResponse(),
          },
        },
      },
    };
    expect(() =>
      compileWithForge(recursiveReqDoc, makeOverlay(["secret"]), TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/must cover Forge-sensitive request field "next"/);
    expect(() =>
      compileWithForge(recursiveReqDoc, makeOverlay(["secret", "next"]), TEST_FORGE_COMPILE_OPTIONS),
    ).not.toThrow();

    // #1452.7: OpenAPI 3.1 propertyNames marks sensitive map keys so the whole container/root must be redacted
    const propNamesDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Property Names Sensitive", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "postSensitive",
            parameters: ACCOUNT_PATH_PARAMS,
            requestBody: jsonRequestBody({
              type: "object",
              properties: {
                secrets: {
                  type: "object",
                  propertyNames: { type: "string", "x-forge-sensitive": true },
                  additionalProperties: { type: "string" },
                },
              },
            }),
            responses: jsonOkResponse(),
          },
        },
      },
    };
    expect(() =>
      compileWithForge(propNamesDoc, makeOverlay(["secrets.*"]), TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/must cover Forge-sensitive request field "secrets"/);
    expect(() =>
      compileWithForge(propNamesDoc, makeOverlay(["secrets"]), TEST_FORGE_COMPILE_OPTIONS),
    ).not.toThrow();
  });
});
