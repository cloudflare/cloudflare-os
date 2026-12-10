import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ActionKind } from "@gadgets/workshop-shared/gatekeeper";
import {
  compileWithForge,
  renderCompiledCatalogModule,
  type RawOpenApiDocument,
} from "../scripts/forge-compiler.js";
import { compileConfiguratorUiModules } from "../scripts/configurator-compiler.js";
import {
  PINNED_OPENAPI_SHA256,
  PINNED_OPENAPI_URL,
  compileMetadataFromDocument,
  formatOpenApiSourceForError,
  loadOpenApiRaw,
  parseOpenApiDocument,
  resolveProvenanceOpenApiUrl,
} from "../scripts/compile-cf-metadata.js";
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
  getCompiledActionPolicy,
  getCompiledOperation,
  getCompiledSlice,
  resolveActionPolicy,
  resolveActionPolicyHints,
  satisfiesDualScopeOAuth,
} from "../src/metadata/evaluators.js";
import {
  buildSafeDashboardUrl,
  classifyCloudflareUpstreamError,
  CloudflareUpstreamError,
} from "../src/metadata/remediation.js";
import {
  ACCOUNT_PATH_PARAMS,
  DEFAULT_ITEM_SETTINGS_PATH,
  DEFAULT_ITEM_UPLOAD_PATH,
  ITEM_PATH_PARAMS,
  TEST_FORGE_COMPILE_OPTIONS,
  jsonOkResponse,
  jsonRequestBody,
  jsonResultResponse,
  makeMultipartBlobTransport,
  makeSettingsReadWriteOverlay,
  makeSettingsReadWriteSpec,
  makeTestReadOp,
  makeTestSlice,
  makeTestWriteOp,
  multipartRequestBody,
} from "./helpers/forge-test-fixtures.js";
import {
  FAIL_CLOSED_POLICY_HINTS,
  applyResponseProjection,
  evaluateOperationPolicy,
  type GatekeeperOverlayDocument,
  type MetadataActionKind,
} from "../src/metadata/overlay-policy.js";
import {
  buildResourceUrlFromSpec,
  computeGrantedResourcePatterns,
  parseResourceUrlFromSpec,
  renderUrlTemplate,
} from "../src/resource-lifecycle.js";
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _METADATA_ACTION_KIND_MATCHES_KERNEL: AssertExact<MetadataActionKind, ActionKind> = true;
void _METADATA_ACTION_KIND_MATCHES_KERNEL;

const makePerDestOverlay = (
  verifiedSpecOmissions?: Record<string, { reason: string; schemaFromWriteOperation?: string }>,
  ignoredReadFields?: Record<string, string>,
): GatekeeperOverlayDocument => ({
  overlay: "per-dest-test",
  slices: {
    items: {
      id: "items",
      title: "Items",
      boundParams: ["account_id", "id"],
      dualScope: { oauthScopes: ["items.write"], apiTokenGroups: ["Items Write"] },
      observerStrategy: "per-resource-probe",
      remediation: {
        dashboardPath: "/{account_id}/items",
        requiredPermissions: ["Items Write"],
        enablementSummary: "Enable Items",
        enablementSteps: ["Enable"],
      },
    },
  },
  operations: {
    "GET /accounts/{account_id}/items/{id}/settings": {
      family: "Items",
      slice: "items",
      methodName: "getSettings",
      semantics: { access: "read", dataExposure: "metadata" },
    },
    "POST /accounts/{account_id}/items/{id}/upload-a": {
      family: "Items",
      slice: "items",
      methodName: "uploadA",
      semantics: { access: "write", dataExposure: "content" },
      actionKind: { tag: "items.upload_a", label: "Upload A" },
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
      executionOutcome: {
        claimBeforeApply: false,
        retryableHttpStatuses: [401, 429],
        outcomeUnknownHttpStatuses: [408],
        retry5xx: false,
        unknownOnPostDispatchTransportError: true,
        preDispatchRetryableStatuses: [401, 408, 429],
        timeoutMs: 30000,
      },
      stateMapping: {
        fetch: ["GET /accounts/{account_id}/items/{id}/settings"],
        patch: "uploadA",
          fullReplace: {
            readOperation: "GET /accounts/{account_id}/items/{id}/settings",
            managedFields: ["managed"],
            ...(verifiedSpecOmissions ? { verifiedSpecOmissions } : {}),
            ...(ignoredReadFields ? { ignoredReadFields } : {}),
          },
      },
    },
    "POST /accounts/{account_id}/items/{id}/upload-b": {
      family: "Items",
      slice: "items",
      methodName: "uploadB",
      semantics: { access: "write", dataExposure: "content" },
      actionKind: { tag: "items.upload_b", label: "Upload B" },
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
      executionOutcome: {
        claimBeforeApply: false,
        retryableHttpStatuses: [401, 429],
        outcomeUnknownHttpStatuses: [408],
        retry5xx: false,
        unknownOnPostDispatchTransportError: true,
        preDispatchRetryableStatuses: [401, 408, 429],
        timeoutMs: 30000,
      },
      stateMapping: {
        fetch: ["GET /accounts/{account_id}/items/{id}/settings"],
        patch: "uploadB",
        fullReplace: {
          readOperation: "GET /accounts/{account_id}/items/{id}/settings",
          managedFields: ["managed"],
        },
      },
    },
  },
});

const makeIncompatibleOpenApi = (writeFieldSchema: Record<string, unknown>) => ({
  openapi: "3.0.3",
  info: { title: "Synthetic Read/Write Type Check", version: "1.0.0" },
  paths: {
    "/accounts/{account_id}/items/{id}/settings": {
      get: {
        operationId: "items_get_settings",
        parameters: [
          { name: "account_id", in: "path", required: true, schema: { type: "string" } },
          { name: "id", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "OK",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    result: {
                      type: "object",
                      properties: {
                        usage_model: { type: "string" },
                        shared: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/accounts/{account_id}/items/{id}/upload": {
      post: {
        operationId: "items_upload",
        parameters: [
          { name: "account_id", in: "path", required: true, schema: { type: "string" } },
          { name: "id", in: "path", required: true, schema: { type: "string" } },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  usage_model: writeFieldSchema,
                  shared: { type: "string" },
                },
              },
            },
          },
        },
        responses: { "200": { description: "OK" } },
      },
    },
  },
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
    expect(FORGE_PROVENANCE.overlaidOperations).toBe(22);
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
    const expectedActions: Record<
      string,
      { autoApprovable: boolean; delivery: string; forgeConfirm: boolean }
    > = {
      "observability.telemetry_query.save": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: false,
      },
      "worker.script.create": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: false,
      },
      "worker.resource.version.create": {
        autoApprovable: true,
        delivery: "continue-with-simulation",
        forgeConfirm: false,
      },
      "worker.resource.version.create_config": {
        autoApprovable: false,
        delivery: "continue-with-simulation",
        forgeConfirm: false,
      },
      "worker.resource.version.deploy": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: false,
      },
      "worker.version.upload": {
        autoApprovable: true,
        delivery: "continue-with-simulation",
        forgeConfirm: false,
      },
      "worker.version.upload_config": {
        autoApprovable: false,
        delivery: "continue-with-simulation",
        forgeConfirm: false,
      },
      "worker.deployment.deploy": {
        autoApprovable: false,
        delivery: "continue-with-simulation",
        forgeConfirm: false,
      },
      "worker.deployment.rollback": {
        autoApprovable: false,
        delivery: "continue-with-simulation",
        forgeConfirm: false,
      },
      "worker.subdomain.update": {
        autoApprovable: false,
        delivery: "continue-with-simulation",
        forgeConfirm: false,
      },
      "worker.secret.put": {
        autoApprovable: false,
        delivery: "continue-with-simulation",
        forgeConfirm: false,
      },
      "worker.secret.delete": {
        autoApprovable: false,
        delivery: "continue-with-simulation",
        forgeConfirm: true,
      },
      "worker.script.delete": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: true,
      },
      "worker.script.force_delete": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: true,
      },
      "worker.resource.delete": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: true,
      },
      "worker.resource.force_delete": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: true,
      },
    };

    expect(Object.keys(CF_ACTIONS).toSorted()).toEqual(Object.keys(expectedActions).toSorted());

    for (const [tag, expected] of Object.entries(expectedActions)) {
      const action = CF_ACTIONS[tag]!;
      const resolved = resolveActionPolicy(tag);
      expect(resolved.kind.tag).toBe(tag);
      expect(resolved.autoApprovable, tag).toBe(expected.autoApprovable);
      expect(resolved.delivery, tag).toBe(expected.delivery);
      expect(action.forgeRequiresConfirmation, tag).toBe(expected.forgeConfirm);
      if (expected.forgeConfirm) {
        expect(action.forgeConfirmationText, tag).toBeTruthy();
      }
    }
  });

  it("invokes real @cloudflare/forge parse() for x-gatekeeper delivery, x-forge-require-confirmation clamping, x-forge-sensitive extraction, and ASCII-only codegen", () => {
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
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                      api_secret: { type: "string", "x-forge-sensitive": true },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "OK" } },
          },
          delete: {
            operationId: "widgets_delete_hidden",
            summary: "Hidden delete endpoint",
            "x-forge-hidden": true,
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };

    const baseOverlay: GatekeeperOverlayDocument = {
      overlay: "test-1.0.0",
      slices: {
        widget: {
          id: "widget",
          title: "Cloudflare Widget",
          boundParams: ["account_id", "widget_id"],
          subresourceFragments: [
            { name: "account", param: "account_id" },
            { name: "widget", param: "widget_id" },
          ],
          observerStrategy: "per-resource-probe",
          remediation: {
            dashboardPath: "/{account_id}/widgets",
            requiredPermissions: ["Widgets:Edit"],
            enablementSummary: "Enable Widgets in Cloudflare Dashboard.",
            enablementSteps: ["Open Widgets in Cloudflare Dashboard."],
            errorCodes: {},
          },
        },
      },
      operations: {
        "PUT /accounts/{account_id}/widgets/{widget_id}": {
          family: "Widgets",
          slice: "widget",
          methodName: "updateWidget",
          semantics: { access: "write", dataExposure: "none" },
          executionOutcome: {
            claimBeforeApply: false,
            retryableHttpStatuses: [401, 429],
            outcomeUnknownHttpStatuses: [],
            retry5xx: true,
            unknownOnPostDispatchTransportError: false,
            preDispatchRetryableStatuses: [401, 408, 429],
          },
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
        },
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
    const uploadOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"];
    expect(uploadOp).toBeDefined();

    // Code-only upload preserving bindings & static assets with live runtime verified and preview URLs disabled stays auto-approvable
    const codeOnly = evaluateCompiledOperationPolicy(
      uploadOp,
      {
        keepBindings: true,
        bindings_inherit: "strict",
        keep_assets: true,
        liveBindingsKnown: true,
        removedInheritedBindingCount: 0,
        liveRuntimeKnown: true,
        runtimeChangedKeys: [],
        clearedRuntimeKeys: [],
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(codeOnly.effectiveAccess).toBe("write");
    expect(codeOnly.autoApprovable).toBe(true);
    expect(codeOnly.delivery).toBe("continue-with-simulation");
    expect(codeOnly.policyHints.permissionChange).toBe(false);
    expect(codeOnly.escalationReason).toBeUndefined();

    // Omitting preview URL state fails closed out of auto-approval to await-decision
    const unknownPreviews = evaluateCompiledOperationPolicy(
      uploadOp,
      { keepBindings: true },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(unknownPreviews.autoApprovable).toBe(false);
    expect(unknownPreviews.delivery).toBe("await-decision");
    expect(unknownPreviews.policyHints.dataExposure).toBe("public");
    expect(unknownPreviews.escalationReason).toContain("subdomain state unknown");

    // Enabled preview URLs also fail closed out of auto-approval to await-decision
    const enabledPreviews = evaluateCompiledOperationPolicy(
      uploadOp,
      { keepBindings: true, previewsEnabledKnown: true, previewsEnabled: true },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(enabledPreviews.autoApprovable).toBe(false);
    expect(enabledPreviews.delivery).toBe("await-decision");
    expect(enabledPreviews.policyHints.dataExposure).toBe("public");
    expect(enabledPreviews.escalationReason).toContain("preview URLs are enabled");

    // Durable Object exports reconciliation / migrations escalate out of auto-approval
    const withExports = evaluateCompiledOperationPolicy(
      uploadOp,
      {
        keepBindings: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
        exports: { MyDO: { type: "durable_object" } },
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(withExports.autoApprovable).toBe(false);
    expect(withExports.delivery).toBe("await-decision");
    expect(withExports.policyHints.effect).toBe("destructive");
    expect(withExports.escalationReason).toContain("Durable Object exports reconciliation");

    const withMigrations = evaluateCompiledOperationPolicy(
      uploadOp,
      {
        keepBindings: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
        migrations: { new_classes: ["MyDO"] },
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(withMigrations.autoApprovable).toBe(false);
    expect(withMigrations.delivery).toBe("await-decision");
    expect(withMigrations.policyHints.effect).toBe("destructive");
    expect(withMigrations.escalationReason).toContain("Durable Object migrations");
    // Explicit non-secret bindings escalate to manual review while preserving simulation delivery
    const explicitBindings = evaluateCompiledOperationPolicy(
      uploadOp,
      {
        keepBindings: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
        bindings: [{ name: "APP_KV", type: "kv_namespace", namespace_id: "ns-1" }],
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(explicitBindings.autoApprovable).toBe(false);
    expect(explicitBindings.delivery).toBe("continue-with-simulation");
    expect(explicitBindings.policyHints.permissionChange).toBe(true);
    expect(explicitBindings.escalationReason).toContain("explicit binding");

    // Dropping inherited bindings escalates to manual review + permissionChange
    const dropBindings = evaluateCompiledOperationPolicy(
      uploadOp,
      { keepBindings: false, previewsEnabledKnown: true, previewsEnabled: false },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(dropBindings.autoApprovable).toBe(false);
    expect(dropBindings.delivery).toBe("continue-with-simulation");
    expect(dropBindings.policyHints.effect).toBe("modify");
    expect(dropBindings.policyHints.permissionChange).toBe(true);
    expect(dropBindings.escalationReason).toContain("keepBindings: false");
    // Changing compatibilityDate or compatibilityFlags escalates to manual review
    const compatChange = evaluateCompiledOperationPolicy(
      uploadOp,
      {
        keepBindings: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
        compatibilityDate: "2026-04-01",
        compatibilityFlags: ["nodejs_compat"],
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(compatChange.autoApprovable).toBe(false);
    expect(compatChange.escalationReason).toContain("compatibility_date");
    expect(compatChange.escalationReason).toContain("compatibility flag");

    // Explicitly clearing compatibilityFlags ([]) also escalates to manual review
    const clearCompatFlags = evaluateCompiledOperationPolicy(
      uploadOp,
      {
        keepBindings: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
        compatibilityFlags: [],
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(clearCompatFlags.autoApprovable).toBe(false);
    expect(clearCompatFlags.escalationReason).toContain("clears compatibility flags");

    // Changing usageModel escalates with costImpact: metered
    const usageChange = evaluateCompiledOperationPolicy(
      uploadOp,
      {
        keepBindings: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
        usageModel: "unbound",
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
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
    const workerSlice = CF_SLICES["worker-script"];
    const accountId = "0123456789abcdef0123456789abcdef";

    const missingPerm = classifyCloudflareUpstreamError({
      status: 403,
      method: "POST",
      path: `/accounts/${accountId}/workers/scripts/edge/versions`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: { success: false, errors: [{ code: 10023, message: "SECRET_RAW_CANARY" }] },
    });
    expect(missingPerm.kind).toBe("missing_permission");
    expect(missingPerm.action).toBe("reconnect_token");
    expect(missingPerm.confidence).toBe("exact-code");
    expect(missingPerm.summary).not.toContain("SECRET_RAW_CANARY");
    expect(missingPerm.dashboardUrl).toBe(
      `https://dash.cloudflare.com/${accountId}/workers-and-pages`,
    );

    const quotaExceeded = classifyCloudflareUpstreamError({
      status: 400,
      method: "POST",
      path: `/accounts/${accountId}/workers/scripts/edge/versions`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: { success: false, errors: [{ code: 10037, message: "Max scripts reached" }] },
    });
    expect(quotaExceeded.kind).toBe("quota_exceeded");
    expect(quotaExceeded.action).toBe("open_dashboard");
    expect(quotaExceeded.dashboardUrl).toBe(
      `https://dash.cloudflare.com/${accountId}/workers-and-pages`,
    );

    const notFound = classifyCloudflareUpstreamError({
      status: 404,
      method: "GET",
      path: `/accounts/${accountId}/workers/scripts/missing/settings`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "missing" },
      body: { success: false, errors: [{ code: 10007, message: "Script not found" }] },
    });
    expect(notFound.kind).toBe("resource_not_found");
    expect(notFound.action).toBe("check_input");
    const undeployedVersion = classifyCloudflareUpstreamError({
      status: 400,
      method: "PUT",
      path: `/accounts/${accountId}/workers/scripts/edge/secrets`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: { success: false, errors: [{ code: 10215, message: "SECRET_RAW_CANARY" }] },
    });
    expect(undeployedVersion.kind).toBe("invalid_request");
    expect(undeployedVersion.confidence).toBe("exact-code");
    expect(undeployedVersion.action).toBe("check_input");
    expect(undeployedVersion.summary).toContain("10215");
    expect(undeployedVersion.summary).not.toContain("SECRET_RAW_CANARY");
    expect(undeployedVersion.dashboardUrl).toBe(
      `https://dash.cloudflare.com/${accountId}/workers-and-pages`,
    );

    const syntaxError = classifyCloudflareUpstreamError({
      status: 400,
      method: "POST",
      path: `/accounts/${accountId}/workers/scripts/edge/versions`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: {
        success: false,
        errors: [{ code: 10021, message: "SECRET_SYNTAX_CANARY: Unexpected token" }],
      },
    });
    expect(syntaxError.kind).toBe("invalid_request");
    expect(syntaxError.confidence).toBe("exact-code");
    expect(syntaxError.action).toBe("check_input");
    expect(syntaxError.summary).toContain("10021");
    expect(syntaxError.summary).not.toContain("SECRET_SYNTAX_CANARY");

    const versionNotFound = classifyCloudflareUpstreamError({
      status: 404,
      method: "GET",
      path: `/accounts/${accountId}/workers/scripts/edge/versions/missing-ver`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: {
        success: false,
        errors: [{ code: 100146, message: "SECRET_VER_CANARY: version missing" }],
      },
    });
    expect(versionNotFound.kind).toBe("resource_not_found");
    expect(versionNotFound.confidence).toBe("exact-code");
    expect(versionNotFound.action).toBe("check_input");
    expect(versionNotFound.summary).toContain("100146");
    expect(versionNotFound.summary).not.toContain("SECRET_VER_CANARY");

    const secretNotFound = classifyCloudflareUpstreamError({
      status: 404,
      method: "DELETE",
      path: `/accounts/${accountId}/workers/scripts/edge/secrets/MISSING`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: {
        success: false,
        errors: [{ code: 10056, message: "SECRET_MISSING_CANARY: secret not found" }],
      },
    });
    expect(secretNotFound.kind).toBe("resource_not_found");
    expect(secretNotFound.confidence).toBe("exact-code");
    expect(secretNotFound.action).toBe("check_input");
    expect(secretNotFound.summary).toContain("10056");
    expect(secretNotFound.summary).not.toContain("SECRET_MISSING_CANARY");

    const invalidDeployment = classifyCloudflareUpstreamError({
      status: 400,
      method: "POST",
      path: `/accounts/${accountId}/workers/scripts/edge/deployments`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: {
        success: false,
        errors: [{ code: 10210, message: "SECRET_DEPLOY_CANARY: invalid version_id" }],
      },
    });
    expect(invalidDeployment.kind).toBe("invalid_request");
    expect(invalidDeployment.confidence).toBe("exact-code");
    expect(invalidDeployment.action).toBe("check_input");
    expect(invalidDeployment.summary).toContain("10210");
    expect(invalidDeployment.summary).not.toContain("SECRET_DEPLOY_CANARY");

    const conflictError = classifyCloudflareUpstreamError({
      status: 409,
      method: "POST",
      path: `/accounts/${accountId}/workers/workers`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: {
        success: false,
        errors: [{ code: 10040, message: "SECRET_CONFLICT_CANARY: already exists" }],
      },
    });
    expect(conflictError.kind).toBe("invalid_request");
    expect(conflictError.confidence).toBe("exact-code");
    expect(conflictError.summary).toContain("10040");
    expect(conflictError.summary).not.toContain("SECRET_CONFLICT_CANARY");

    const previewLengthError = classifyCloudflareUpstreamError({
      status: 400,
      method: "POST",
      path: `/accounts/${accountId}/workers/workers`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: {
        success: false,
        errors: [{ code: 100315, message: "SECRET_PREVIEW_CANARY: >54 chars" }],
      },
    });
    expect(previewLengthError.kind).toBe("invalid_request");
    expect(previewLengthError.confidence).toBe("exact-code");
    expect(previewLengthError.summary).toContain("100315");
    expect(previewLengthError.summary).not.toContain("SECRET_PREVIEW_CANARY");

    const ambiguous = classifyCloudflareUpstreamError({
      status: 403,
      method: "GET",
      path: "/accounts/{accountId}/workers/scripts/edge/settings",
      boundValues: { account_id: accountId, script_name: "edge" },
      body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
    });
    expect(ambiguous.kind).toBe("missing_permission");

    // Dashboard URL sanitizer rejects non-32-hex account_id and traversal
    expect(
      buildSafeDashboardUrl("/{account_id}/workers-and-pages", { account_id: "../evil" }),
    ).toBe("https://dash.cloudflare.com/");
    expect(
      buildSafeDashboardUrl("/{account_id}/workers-and-pages", { account_id: accountId }),
    ).toBe(`https://dash.cloudflare.com/${accountId}/workers-and-pages`);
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

    // Both account-wide and per-Worker observability work with workers-observability.read alone.
    expect(
      satisfiesDualScopeOAuth(workerObsDual, [
        "workers-observability.read",
        "workers-scripts.metadata_read",
      ]),
    ).toBe(true);
    expect(satisfiesDualScopeOAuth(workerObsDual, ["workers-observability.read"])).toBe(true);
    expect(satisfiesDualScopeOAuth(workerObsDual, ["workers-scripts.metadata_read"])).toBe(false);
    expect(satisfiesDualScopeOAuth(workerObsDual, ["user-details.read"])).toBe(false);
    expect(computeGrantedResourcePatterns(CF_SLICES, ["workers-observability.read"])).toEqual([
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
        widget: {
          id: "widget",
          title: "Widget",
          boundParams: ["account_id", "widget_id"],
          subresourceFragments: [
            { name: "account", param: "account_id" },
            { name: "widget", param: "widget_id" },
          ],
          observerStrategy: "per-resource-probe",
          remediation: {
            dashboardPath: "/{account_id}/widgets/{widget_id}",
            requiredPermissions: ["Widgets:Edit"],
            enablementSummary: "Enable Widgets",
            enablementSteps: ["Open Widgets"],
            errorCodes: {},
          },
        },
      },
      operations: {
        "PUT /accounts/{account_id}/widgets/{widget_id}": {
          family: "Widgets",
          slice: "widget",
          methodName: "updateWidget",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "widget.update", label: "Update widget" },
          delivery: "await-decision",
          autoApprovable: false,
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          executionOutcome: {
            claimBeforeApply: false,
            retryableHttpStatuses: [401, 429],
            outcomeUnknownHttpStatuses: [],
            retry5xx: true,
            unknownOnPostDispatchTransportError: false,
            preDispatchRetryableStatuses: [401, 408, 429],
          },
          stateMapping: {
            fetch: ["GET /accounts/{account_id}/widgets/{widget_id}/missing"],
            patch: "updateWidget",
          },
        },
      },
    };
    const syntheticOpenApi = {
      openapi: "3.0.3",
      info: { title: "Synthetic", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          put: {
            operationId: "widgets_update",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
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
        dropPoisonedCount: true,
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
        dropPoisonedCount: true,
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
          remediation: {
            dashboardPath: "/{account_id}/obs",
            requiredPermissions: ["Obs:Read"],
            enablementSummary: "Enable Obs",
            enablementSteps: ["Open Obs"],
            errorCodes: {},
          },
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
      "drops 2 inherited Worker binding(s) (keepBindings: false)",
    );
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
    const openApi = {
      openapi: "3.0.3",
      info: { title: "Synthetic Full-Replace API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items/{id}/settings": {
          get: {
            operationId: "items_get_settings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        result: {
                          type: "object",
                          properties: {
                            shared: { type: "string" },
                            omitted_on_a: {
                              type: "object",
                              properties: { max: { type: "integer" } },
                              additionalProperties: false,
                            },
                            managed: { type: "string" },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/items/{id}/upload-a": {
          post: {
            operationId: "items_upload_a",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      shared: { type: "string" },
                      managed: { type: "string" },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "OK" } },
          },
        },
        "/accounts/{account_id}/items/{id}/upload-b": {
          post: {
            operationId: "items_upload_b",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      shared: { type: "string" },
                      omitted_on_a: {
                        type: "object",
                        properties: { max: { type: "integer" } },
                        additionalProperties: false,
                      },
                      managed: { type: "string" },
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
        items: {
          id: "items",
          title: "Items",
          boundParams: ["account_id", "id"],
          dualScope: { oauthScopes: ["items:write"], apiTokenGroups: ["Items Write"] },
          observerStrategy: "per-resource-probe",
          remediation: {
            dashboardPath: "/{account_id}/items",
            requiredPermissions: ["Items Write"],
            enablementSummary: "Enable Items",
            enablementSteps: ["Enable"],
          },
        },
      },
      operations: {
        "GET /accounts/{account_id}/items/{id}/settings": {
          family: "Items",
          slice: "items",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/items/{id}/upload": {
          family: "Items",
          slice: "items",
          methodName: "upload",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "items.upload", label: "Upload" },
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
          executionOutcome: {
            claimBeforeApply: false,
            retryableHttpStatuses: [401, 429],
            outcomeUnknownHttpStatuses: [408],
            retry5xx: false,
            unknownOnPostDispatchTransportError: true,
            preDispatchRetryableStatuses: [401, 408, 429],
            timeoutMs: 30000,
          },
          stateMapping: {
            fetch: ["GET /accounts/{account_id}/items/{id}/settings"],
            patch: "upload",
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/items/{id}/settings",
              managedFields: [],
            },
          },
        },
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
    expect(untrustedPayload.escalationReason).toContain("changes 1 unrecognized runtime setting(s)");
    expect(untrustedPayload.escalationReason).toContain("limits");
    expect(untrustedPayload.escalationReason).toContain("1 unrecognized setting(s)");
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
    const jsonUploadOp = CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"];
    const multipartUploadOp = CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"];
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
  it("detects drift between overlays/cf-gatekeeper.policy.json, cf-catalog.ts, and generated configurator UIs", () => {
    const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const overlayRaw = readFileSync(
      resolve(pkgDir, "overlays/cf-gatekeeper.policy.json"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    const overlaySha256 = createHash("sha256").update(overlayRaw).digest("hex");
    expect(FORGE_PROVENANCE.overlaySha256).toBe(overlaySha256);

    const configuratorModules = compileConfiguratorUiModules(
      {
        provenance: FORGE_PROVENANCE,
        slices: CF_SLICES,
        operations: CF_OPERATIONS,
        actions: CF_ACTIONS,
      },
      {
        regenerateCommand: "pnpm --filter @gadgets/cloudflare-gatekeeper run compile:metadata",
        typesImportPath: "./cloudflare-configurator-types",
        grantConstantName: "WORKER_ADMIN_GRANT",
        grantHandlerName: "grantWorkerAdminAccess",
      },
    );
    expect(configuratorModules.length).toBeGreaterThan(0);
    for (const mod of configuratorModules) {
      const committed = readFileSync(
        resolve(pkgDir, "src/configurator", mod.fileName),
        "utf8",
      ).replace(/\r\n/g, "\n");
      expect(committed, `Drift detected in src/configurator/${mod.fileName}`).toBe(
        mod.source.replace(/\r\n/g, "\n"),
      );
    }
  });
  it("keeps custom CF_OPENAPI_SPEC URLs, statusText, and response bodies out of compiler diagnostics (#1396.1)", async () => {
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
  it("treats empty x-forge-require-confirmation as confirmation floor and blocks read short-circuits (#1396.2)", () => {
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
    expect(compiled.operations["POST /accounts/{account_id}/items/{id}/upload-a"]?.confirmation).toBe(
      "",
    );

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
    ).toThrow(/declares upstream x-forge-require-confirmation and cannot be classified as access="read"/);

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
  it("rejects carry-forward fields whose required write subkeys are absent from read schema (#1396.3)", () => {
    const overlay = makePerDestOverlay();
    const openApiWithUnsatisfiableRequiredSubkey = {
      openapi: "3.0.3",
      info: { title: "Carry-Forward Required Subkey Test", version: "1.0.0" },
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
                      properties: {
                        managed: { type: "string" },
                    cache_options: {
                      type: "object",
                      required: ["enabled"],
                      properties: { enabled: { type: "boolean" } },
                    },
                      },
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
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      managed: { type: "string" },
                      cache_options: {
                        type: "object",
                        required: ["enabled", "region"],
                        properties: {
                          enabled: { type: "boolean" },
                          region: { type: "string" },
                        },
                      },
                    },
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
    expect(() =>
      compileWithForge(openApiWithUnsatisfiableRequiredSubkey, overlay, {
        forgePackageVersion: "0.4.0",
        openApiSha256: "a".repeat(64),
        overlaySha256: "b".repeat(64),
      }),
    ).toThrow(/cache_options\.region: required by write schema but absent from read schema/);

    // Also reject a write-required subkey that is declared in read properties but optional in readSchema.required.
    const openApiWithOptionalReadSubkey = structuredClone(
      openApiWithUnsatisfiableRequiredSubkey,
    ) as unknown as {
      paths: Record<
        string,
        {
          get: {
            responses: Record<
              string,
              {
                content: Record<
                  string,
                  { schema: { properties: Record<string, unknown> } }
                >;
              }
            >;
          };
        }
      >;
    };
    openApiWithOptionalReadSubkey.paths["/accounts/{account_id}/items/{id}/settings"]!.get.responses[
      "200"
    ]!.content["application/json"]!.schema.properties.cache_options = {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        region: { type: "string" },
      },
      required: ["enabled"],
    };
    expect(() =>
      compileWithForge(openApiWithOptionalReadSubkey, overlay, {
        forgePackageVersion: "0.4.0",
        openApiSha256: "a".repeat(64),
        overlaySha256: "b".repeat(64),
      }),
    ).toThrow(/cache_options\.region: required by write schema but optional in read schema/);
  });

  it("distinguishes readOnly fields from unmodeled non-readOnly read fields in fullReplace (#1396.3)", () => {
    const openApi = {
      openapi: "3.0.3",
      info: { title: "ReadOnly vs Unmodeled Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items/{id}/settings": {
          get: {
            operationId: "getItemSettings",
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        managed: { type: "string" },
                        shared: { type: "string" },
                        server_timestamp: { type: "string", readOnly: true },
                        new_setting: { type: "string" },
                      },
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
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      managed: { type: "string" },
                      shared: { type: "string" },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "OK" } },
          },
        },
        "/accounts/{account_id}/items/{id}/upload-b": {
          post: {
            operationId: "uploadB",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      managed: { type: "string" },
                      shared: { type: "string" },
                      new_setting: { type: "string" },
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

    // Unmodeled non-readOnly field fails compilation until explicitly documented.
    expect(() =>
      compileWithForge(openApi, makePerDestOverlay(), { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/new_setting.*is not marked readOnly and is absent from destination/);

    // Explicit ignoredReadFields documents the non-readOnly exclusion; readOnly fields remain auto-ignored.
    const catalog = compileWithForge(
      openApi,
      makePerDestOverlay(undefined, {
        new_setting: "Script-level setting not modified by upload-a.",
      }),
      { forgePackageVersion: "0.4.0-test" },
    );
    const proj =
      catalog.operations["POST /accounts/{account_id}/items/{id}/upload-a"]?.stateMapping
        ?.fullReplaceProjection;
    expect(proj?.ignoredReadFields).toEqual(["new_setting", "server_timestamp"]);
    expect(proj?.documentedIgnoredReadFields).toEqual({
      new_setting: "Script-level setting not modified by upload-a.",
    });

    // Redundant ignoredReadFields entry on an already-readOnly field fails closed.
    expect(() =>
      compileWithForge(
        openApi,
        makePerDestOverlay(undefined, {
          new_setting: "Script-level setting not modified by upload-a.",
          server_timestamp: "redundant readOnly",
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/already marked readOnly/);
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
      slices: { s: makeTestSlice("s", { boundParams: ["account_id"], observerStrategy: "account-probe" }) },
      operations: { "POST /accounts/{account_id}/items/{id}": baseOp },
    };

    expect(() =>
      compileWithForge(openApi, baseOverlay, { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(
      /accepts Forge-sensitive request fields \(metadata\.assets\.jwt, token\) and must declare writeOnlyRedaction/,
    );
    // A bare leaf name ("jwt") must NOT satisfy nested path "metadata.assets.jwt".
    expect(() =>
      compileWithForge(
        openApi,
        {
          ...baseOverlay,
          operations: {
            "POST /accounts/{account_id}/items/{id}": {
              ...baseOp,
              writeOnlyRedaction: {
                fields: ["token", "jwt"],
                redactedFormat: "length-only",
                redactInApprovalCard: true,
                redactInLogsAndErrors: true,
                neverReadBack: true,
              },
            },
          },
        },
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/must cover Forge-sensitive request field "metadata\.assets\.jwt"/);
    const compiled = compileWithForge(
      openApi,
      {
        ...baseOverlay,
        operations: {
          "POST /accounts/{account_id}/items/{id}": {
            ...baseOp,
            writeOnlyRedaction: {
              fields: ["token", "metadata.assets.jwt"],
              redactedFormat: "length-only",
              redactInApprovalCard: true,
              redactInLogsAndErrors: true,
              neverReadBack: true,
            },
          },
        },
      },
      { forgePackageVersion: "0.4.0-test" },
    );
    expect(
      compiled.operations["POST /accounts/{account_id}/items/{id}"]?.writeOnlyRedaction?.fields,
    ).toEqual(["token", "metadata.assets.jwt"]);
    // Covering a parent prefix ("metadata.assets") also covers "metadata.assets.jwt".
    const prefixCompiled = compileWithForge(
      openApi,
      {
        ...baseOverlay,
        operations: {
          "POST /accounts/{account_id}/items/{id}": {
            ...baseOp,
            writeOnlyRedaction: {
              fields: ["token", "metadata.assets"],
              redactedFormat: "length-only",
              redactInApprovalCard: true,
              redactInLogsAndErrors: true,
              neverReadBack: true,
            },
          },
        },
      },
      { forgePackageVersion: "0.4.0-test" },
    );
    expect(
      prefixCompiled.operations["POST /accounts/{account_id}/items/{id}"]?.writeOnlyRedaction
        ?.fields,
    ).toEqual(["token", "metadata.assets"]);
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

  it("rejects unmatched non-readOnly nested object subkeys in fullReplaceProjection (1396-B3)", () => {
    const openApi = makeSettingsReadWriteSpec({
      openapi: "3.1.0",
      title: "Nested Subkey Test",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "post",
      writeOperationId: "uploadItem",
      readResultSchema: {
        type: "object",
        properties: {
          cache_options: {
            type: "object",
            properties: {
              enabled: { type: "boolean" },
              regional_cache: { type: "boolean" },
              computed_state: { type: "string", readOnly: true },
            },
          },
        },
      },
      writeSchema: {
        type: "object",
        properties: {
          cache_options: {
            type: "object",
            additionalProperties: false,
            properties: { enabled: { type: "boolean" } },
          },
        },
      },
    });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "nested-subkey-test",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
    });

    expect(() => compileWithForge(openApi, overlay, TEST_FORGE_COMPILE_OPTIONS)).toThrow(
      /cache_options\.regional_cache: present in read schema \(not readOnly\) but absent from write schema/,
    );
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

  it("preserves branch-specific oneOf requirements during read/write carry-forward checks (1396-P2-3)", () => {
    const readPlacement = {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          properties: {
            mode: { type: "string", enum: ["smart"] },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["region"],
          properties: {
            region: { type: "string" },
          },
        },
      ],
    };
    const tightenedWritePlacement = {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          // Adding required "region" to the Smart Placement branch makes read `{ mode: "smart" }` invalid.
          required: ["region"],
          properties: {
            mode: { type: "string", enum: ["smart"] },
            region: { type: "string" },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["region"],
          properties: {
            region: { type: "string" },
          },
        },
      ],
    };
    const makeOpenApi = (writePlacement: unknown) =>
      makeSettingsReadWriteSpec({
        openapi: "3.1.0",
        title: "OneOf Branch Compatibility Test",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "post",
        writeOperationId: "uploadItem",
        readResultSchema: {
          type: "object",
          properties: {
            placement: {
              allOf: [
                readPlacement,
                { type: "object", properties: { status: { type: "string", readOnly: true } } },
              ],
            },
          },
        },
        writeSchema: { type: "object", properties: { placement: writePlacement } },
      });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "oneof-branch-test",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
    });

    // Identical branch structure (plus readOnly status on read) must pass.
    expect(() =>
      compileWithForge(makeOpenApi(readPlacement), overlay, { forgePackageVersion: "0.4.0-test" }),
    ).not.toThrow();

    // Tightening the Smart Placement branch in write schema must fail compilation.
    expect(() =>
      compileWithForge(makeOpenApi(tightenedWritePlacement), overlay, {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/placement\[variant 0\]: read schema matches none of the 2 write schema variants/);
  });

  it("covers env.* secret binding paths in POST workers/{worker_id}/versions writeOnlyRedaction", () => {
    const versionOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"];
    expect(versionOp?.writeOnlyRedaction?.fields).toEqual(
      expect.arrayContaining([
        "assets.jwt",
        "bindings[].key_base64",
        "bindings[].key_jwk",
        "bindings[].text",
        "env.*.key_base64",
        "env.*.key_jwk",
        "env.*.text",
      ]),
    );
  });

  it("rejects fullReplace when a oneOf write body has no branch accepting all auto-carried fields", () => {
    const openApi = makeSettingsReadWriteSpec({
      openapi: "3.1.0",
      title: "OneOf Body Projection Test",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "post",
      writeOperationId: "uploadItem",
      readResultSchema: {
        type: "object",
        properties: {
          limits: { type: "object", properties: { cpu_ms: { type: "integer" } } },
          placement: { type: "object", properties: { mode: { type: "string" } } },
        },
      },
      writeSchema: {
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            properties: { limits: { type: "object", properties: { cpu_ms: { type: "integer" } } } },
          },
          {
            type: "object",
            additionalProperties: false,
            properties: { placement: { type: "object", properties: { mode: { type: "string" } } } },
          },
        ],
      },
    });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "oneof-body-test",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
    });

    expect(() => compileWithForge(openApi, overlay, TEST_FORGE_COMPILE_OPTIONS)).toThrow(
      /no single variant accepts all auto-carried fields \[limits, placement\]/,
    );
  });

  it("intersects allOf types (number & integer -> integer) and rejects incompatible additionalProperties value schemas", () => {
    const makeDoc = (readProps: Record<string, unknown>, writeProps: Record<string, unknown>) =>
      makeSettingsReadWriteSpec({
        openapi: "3.1.0",
        title: "AllOf And AdditionalProps Test",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "post",
        writeOperationId: "uploadItem",
        readResultSchema: { type: "object", properties: readProps },
        writeSchema: { type: "object", properties: writeProps },
      });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "allof-additionalprops-test",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
    });

    // allOf [number, integer] narrows write side to integer; read number is incompatible.
    expect(() =>
      compileWithForge(
        makeDoc(
          { quota: { type: "number" } },
          { quota: { allOf: [{ type: "number" }, { type: "integer" }] } },
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/quota: read type "number" is incompatible with write type\(s\) integer/);

    // Disjoint allOf types fail as unsatisfiable rather than falling back to the first branch.
    expect(() =>
      compileWithForge(
        makeDoc(
          { quota: { type: "string" } },
          { quota: { allOf: [{ type: "string" }, { type: "number" }] } },
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/unsatisfiable/);

    // Incompatible additionalProperties value schemas fail compilation.
    expect(() =>
      compileWithForge(
        makeDoc(
          { labels: { type: "object", additionalProperties: { type: "string" } } },
          { labels: { type: "object", additionalProperties: { type: "boolean" } } },
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/labels\.\*: read type "string" is incompatible with write type\(s\) boolean/);

    // Unconstrained additionalProperties: true on read vs typed additionalProperties on write fails.
    expect(() =>
      compileWithForge(
        makeDoc(
          { labels: { type: "object", additionalProperties: true } },
          { labels: { type: "object", additionalProperties: { type: "boolean" } } },
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/labels\.\*: read schema has untyped value while write schema requires boolean/);
  });

  it("escalates verified usage_model and compatibility_date changes even when raw input is blank (1396-P4-2)", () => {
    const uploadOp = CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"];
    expect(uploadOp).toBeDefined();

    const blankUsageEval = evaluateCompiledOperationPolicy(
      uploadOp!,
      {
        keepBindings: true,
        liveRuntimeKnown: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
        usageModel: "",
        runtimeChangedKeys: ["usage_model"],
        clearedRuntimeKeys: [],
        effectiveRuntimeSettings: { usage_model: "unbound" },
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(blankUsageEval.autoApprovable).toBe(false);
    expect(blankUsageEval.policyHints.costImpact).toBe("metered");
    expect(blankUsageEval.escalationReason).toContain("changes usage_model (unbound)");

    const blankDateEval = evaluateCompiledOperationPolicy(
      uploadOp!,
      {
        keepBindings: true,
        liveRuntimeKnown: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
        compatibilityDate: "   ",
        runtimeChangedKeys: ["compatibility_date"],
        clearedRuntimeKeys: [],
        effectiveRuntimeSettings: { compatibility_date: "2026-03-01" },
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(blankDateEval.autoApprovable).toBe(false);
    expect(blankDateEval.escalationReason).toContain("changes compatibility_date (2026-03-01)");
  });

  it("rejects non-union fullReplace write schemas with required fields missing or optional in read schema (1396-P4-3)", () => {
    const makeDoc = (
      readProps: Record<string, unknown>,
      readRequired: string[],
      writeProps: Record<string, unknown>,
      writeRequired: string[],
    ) =>
      makeSettingsReadWriteSpec({
        openapi: "3.1.0",
        title: "Non-Union Required Check Test",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "post",
        writeOperationId: "uploadItem",
        readResultSchema: { type: "object", required: readRequired, properties: readProps },
        writeSchema: { type: "object", required: writeRequired, properties: writeProps },
      });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "non-union-required-test",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
    });

    // Write requires "token" which is absent from read -> fail unless in managedFields.
    expect(() =>
      compileWithForge(
        makeDoc(
          { label: { type: "string" } },
          ["label"],
          { label: { type: "string" }, token: { type: "string" } },
          ["token"],
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/requires writable field "token", which is not auto-carried/);

    // Write requires "label" which read marks optional -> fail unless in managedFields.
    expect(() =>
      compileWithForge(
        makeDoc(
          { label: { type: "string" } },
          [],
          { label: { type: "string" } },
          ["label"],
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/requires writable field "label", which is optional in readOperation/);

    // Write requires "label" which read also requires -> succeeds.
    expect(() =>
      compileWithForge(
        makeDoc(
          { label: { type: "string" } },
          ["label"],
          { label: { type: "string" } },
          ["label"],
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).not.toThrow();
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
          remediation: {
            dashboardPath: "/{account_id}/obs",
            requiredPermissions: ["Obs:Read"],
            enablementSummary: "Enable Obs",
            enablementSteps: ["Open Obs"],
            errorCodes: {},
          },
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
              dropPoisonedCount: true,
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

  it("rejects fullReplace auto-carry when write schema narrows numeric, string, array, or object bounds (1396-P5-2)", () => {
    const makeDoc = (readProps: Record<string, unknown>, writeProps: Record<string, unknown>) =>
      makeSettingsReadWriteSpec({
        title: "Bounds Narrowing",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "post",
        writeOperationId: "upload_item",
        readResultSchema: { type: "object", properties: readProps },
        writeSchema: { type: "object", properties: writeProps },
      });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "bounds-narrowing",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
    });

    // Write adds maximum: 50 on nested limits.cpu_ms when read has no maximum -> reject.
    expect(() =>
      compileWithForge(
        makeDoc(
          { limits: { type: "object", properties: { cpu_ms: { type: "integer" } } } },
          { limits: { type: "object", properties: { cpu_ms: { type: "integer", maximum: 50 } } } },
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/limits\.cpu_ms: write schema requires maximum 50/);

    // Read bounds (10..50) subsume write bounds (1..100) -> succeed.
    expect(() =>
      compileWithForge(
        makeDoc(
          {
            limits: {
              type: "object",
              properties: { cpu_ms: { type: "integer", minimum: 10, maximum: 50 } },
            },
          },
          {
            limits: {
              type: "object",
              properties: { cpu_ms: { type: "integer", minimum: 1, maximum: 100 } },
            },
          },
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).not.toThrow();

    // Write narrows maxLength / pattern / format / maxItems / maxProperties -> reject.
    expect(() =>
      compileWithForge(
        makeDoc({ name: { type: "string", maxLength: 100 } }, { name: { type: "string", maxLength: 32 } }),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/name: write schema requires maxLength 32/);

    expect(() =>
      compileWithForge(
        makeDoc({ tag: { type: "string" } }, { tag: { type: "string", pattern: "^[a-z]+$" } }),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/tag: write schema requires pattern/);

    expect(() =>
      compileWithForge(
        makeDoc(
          { tags: { type: "array", items: { type: "string" } } },
          { tags: { type: "array", items: { type: "string" }, maxItems: 5 } },
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/tags: write schema requires maxItems 5/);

    expect(() =>
      compileWithForge(
        makeDoc(
          { meta: { type: "object", additionalProperties: { type: "string" } } },
          { meta: { type: "object", additionalProperties: { type: "string" }, maxProperties: 10 } },
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/meta: write schema requires maxProperties 10/);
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
          remediation: {
            dashboardPath: "/{account_id}",
            requiredPermissions: ["Workers"],
            enablementSummary: "Enable Workers",
            enablementSteps: ["Grant permission"],
          },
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
        "GET /accounts/{account_id}/items/{id}": {
          family: "Test",
          slice: "s",
          methodName: "getItem",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "PUT /accounts/{account_id}/items/{id}": {
          family: "Test",
          slice: "s",
          methodName: "putItem",
          ...(requiredOAuthScopes ? { requiredOAuthScopes } : {}),
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "test.item.put", label: "Put item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          autoApprovable: false,
          executionOutcome: {
            claimBeforeApply: true,
            retryableHttpStatuses: [429],
            outcomeUnknownHttpStatuses: [408],
            retry5xx: false,
            unknownOnPostDispatchTransportError: true,
            preDispatchRetryableStatuses: [429],
            timeoutMs: 30000,
          },
        },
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
        makeDoc(["workers-scripts.metadata_read"], ["workers-scripts.write", "workers-scripts.admin"]),
        makeOverlay(["workers-scripts.admin"]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).not.toThrow();
  });

  it("rejects overlapping write oneOf, allOf branch additionalProperties conflicts, and unmodeled keywords (1396-P6-2)", () => {
    const makeDoc = (readProps: Record<string, unknown>, writeProps: Record<string, unknown>) =>
      makeSettingsReadWriteSpec({
        title: "OneOf/AllOf Composition",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "post",
        writeOperationId: "upload_item",
        readResultSchema: { type: "object", properties: readProps },
        writeSchema: { type: "object", properties: writeProps },
      });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "composition-check",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
    });

    // Overlapping oneOf branches: read integer 0..100 matches BOTH >=0 and <=100 -> reject.
    expect(() =>
      compileWithForge(
        makeDoc(
          { quota: { type: "integer", minimum: 0, maximum: 100 } },
          {
            quota: {
              oneOf: [
                { type: "integer", minimum: 0 },
                { type: "integer", maximum: 100 },
              ],
            },
          },
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/cannot be proven to match exactly one of 2 write oneOf branches/);

    // Disjoint oneOf branches: read integer 0..10 matches 0..15 and is disjoint from 16..100 -> succeed.
    expect(() =>
      compileWithForge(
        makeDoc(
          { quota: { type: "integer", minimum: 0, maximum: 10 } },
          {
            quota: {
              oneOf: [
                { type: "integer", minimum: 0, maximum: 15 },
                { type: "integer", minimum: 16, maximum: 100 },
              ],
            },
          },
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).not.toThrow();

    // allOf where branch 1 has additionalProperties: false and only declares "a" forbids "b" from branch 2.
    expect(() =>
      compileWithForge(
        makeDoc(
          {
            cfg: {
              type: "object",
              properties: { a: { type: "string" }, b: { type: "string" } },
            },
          },
          {
            cfg: {
              allOf: [
                {
                  type: "object",
                  properties: { a: { type: "string" } },
                  additionalProperties: false,
                },
                {
                  type: "object",
                  properties: { b: { type: "string" } },
                },
              ],
            },
          },
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/cfg\.b: present in read schema \(not readOnly\) but absent from write schema/);

    // Unmodeled JSON Schema keywords (not / dependentRequired) fail closed.
    expect(() =>
      compileWithForge(
        makeDoc(
          { name: { type: "string" } },
          { name: { type: "string", not: { enum: ["reserved"] } } },
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/unmodeled JSON Schema keyword\(s\) \[not\]/);
  });

  it("marks authentication_failed responses observerIndeterminate while keeping permission denials definitive (1396-P6-3)", () => {
    const expired6003 = classifyCloudflareUpstreamError({
      status: 403,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-worker",
      body: { success: false, errors: [{ code: 6003, message: "Invalid request headers" }] },
      slice: CF_SLICES["worker-script"],
      boundValues: { account_id: "0123456789abcdef0123456789abcdef", script_name: "my-worker" },
    });
    expect(expired6003.kind).toBe("authentication_failed");
    expect(expired6003.action).toBe("reconnect_token");
    expect(expired6003.observerIndeterminate).toBe(true);

    const auth401Code10000 = classifyCloudflareUpstreamError({
      status: 401,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-worker",
      body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
      slice: CF_SLICES["worker-script"],
      boundValues: { account_id: "0123456789abcdef0123456789abcdef", script_name: "my-worker" },
    });
    expect(auth401Code10000.kind).toBe("authentication_failed");
    expect(auth401Code10000.action).toBe("reconnect_token");
    expect(auth401Code10000.observerIndeterminate).toBe(true);

    const auth401Fallback = classifyCloudflareUpstreamError({
      status: 401,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-worker",
      body: {},
      slice: CF_SLICES["worker-script"],
      boundValues: { account_id: "0123456789abcdef0123456789abcdef", script_name: "my-worker" },
    });
    expect(auth401Fallback.kind).toBe("authentication_failed");
    expect(auth401Fallback.observerIndeterminate).toBe(true);

    const permDenied9109 = classifyCloudflareUpstreamError({
      status: 403,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-worker",
      body: { success: false, errors: [{ code: 9109, message: "Unauthorized" }] },
      slice: CF_SLICES["worker-script"],
      boundValues: { account_id: "0123456789abcdef0123456789abcdef", script_name: "my-worker" },
    });
    expect(permDenied9109.kind).toBe("missing_permission");
    expect(permDenied9109.observerIndeterminate).toBe(false);
  });

  it("accepts leading-underscore existing Worker names in lifecycle URLs while keeping creatablePattern strict (1399-P6-4)", () => {
    const lifecycle = CF_SLICES["worker-script"].lifecycle!;
    const accountId = "0123456789abcdef0123456789abcdef";
    const built = buildResourceUrlFromSpec(lifecycle, {
      accountId,
      scriptName: "_internal",
    });
    expect(built).toBe(`https://dash.cloudflare.com/${accountId}/workers/services/view/_internal`);
    expect(parseResourceUrlFromSpec(lifecycle, built)).toEqual({
      accountId,
      scriptName: "_internal",
    });
    expect(() =>
      renderUrlTemplate(
        lifecycle.urlTemplate,
        lifecycle.urlParams,
        { accountId, scriptName: "_internal" },
        "create",
      ),
    ).toThrow();
    expect(
      buildSafeDashboardUrl("/{account_id}/workers/services/view/{script_name}", {
        account_id: accountId,
        script_name: "_internal",
      }),
    ).toBe(`https://dash.cloudflare.com/${accountId}/workers/services/view/_internal`);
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
      slices: { s: makeTestSlice("s", { boundParams: ["account_id"], observerStrategy: "account-probe" }) },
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
  });

  it("treats omitted read additionalProperties as unconstrained and preserves shared anyOf fields (1396-P7-2, 1396-P7-3)", () => {
    const makeOverlay = (managedFields: string[]) =>
      makeSettingsReadWriteOverlay({
        overlay: "p7-schema-check",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "POST",
        managedFields,
      });

    // 1396-P7-2: Omitted read-side additionalProperties defaults to true in OpenAPI 3.0,
    // so it must fail against a write schema restricting extra values to integers.
    const makeExtraIntSpec = (readMetaExtra?: boolean) =>
      makeSettingsReadWriteSpec({
        title: "Test",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "post",
        writeOperationId: "upload_item",
        readResultSchema: {
          type: "object",
          properties: {
            name: { type: "string" },
            meta: {
              type: "object",
              properties: { known: { type: "integer" } },
              ...(readMetaExtra !== undefined ? { additionalProperties: readMetaExtra } : {}),
            },
          },
        },
        writeSchema: {
          type: "object",
          properties: {
            name: { type: "string" },
            meta: {
              type: "object",
              properties: { known: { type: "integer" } },
              additionalProperties: { type: "integer" },
            },
          },
        },
      });
    expect(() =>
      compileWithForge(makeExtraIntSpec(undefined), makeOverlay(["name"]), TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/meta\.\*: read schema has untyped value while write schema requires integer/);

    // Explicit additionalProperties: false on read makes carry-forward provably safe.
    expect(() =>
      compileWithForge(makeExtraIntSpec(false), makeOverlay(["name"]), TEST_FORGE_COMPILE_OPTIONS),
    ).not.toThrow();

    // 1396-P7-3: Shared field across write anyOf branches must use nonexclusive union
    // so valid carry-forward is accepted while branch-level constraints stay enforced.
    const openApiSharedAnyOf = makeSettingsReadWriteSpec({
      title: "Test",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "post",
      writeOperationId: "upload_item",
      readResultSchema: {
        type: "object",
        properties: { mode: { type: "string" }, config: { type: "string" } },
      },
      writeSchema: {
        anyOf: [
          {
            type: "object",
            properties: { mode: { type: "string", const: "a" }, config: { type: "string" } },
            required: ["mode"],
          },
          {
            type: "object",
            properties: { mode: { type: "string", const: "b" }, config: { type: "string" } },
            required: ["mode"],
          },
        ],
      },
    });
    const compiledAnyOf = compileWithForge(
      openApiSharedAnyOf,
      makeOverlay(["mode"]),
      TEST_FORGE_COMPILE_OPTIONS,
    );
    const op = compiledAnyOf.operations[`POST ${DEFAULT_ITEM_UPLOAD_PATH}`];
    expect(op?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["config"]);
  });

  it("sanitizes rejected fetch errors in loadOpenApiRaw without leaking URL credentials (#1396-P8-1)", async () => {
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

  it("marks outcome-unknown mutation statuses non-retryable and directs callers to verify upstream state (#1396-P8-2)", () => {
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

  it("validates object-level maxProperties and minProperties on assembled full-replace projections (#1396-P8-3)", () => {
    const makeOverlay = (managedFields: string[]) =>
      makeSettingsReadWriteOverlay({
        overlay: "p8-max-props",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "POST",
        managedFields,
      });

    const baseOpenApi = (writeSchema: Record<string, unknown>) =>
      makeSettingsReadWriteSpec({
        title: "Test",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "post",
        writeOperationId: "upload_item",
        readResultSchema: {
          type: "object",
          properties: {
            main_module: { type: "string" },
            compatibility_date: { type: "string" },
            usage_model: { type: "string" },
          },
        },
        writeSchema,
      });

    // maxProperties=1 cannot fit 1 managed field + 2 auto-carried fields
    expect(() =>
      compileWithForge(
        baseOpenApi({
          type: "object",
          maxProperties: 1,
          properties: {
            main_module: { type: "string" },
            compatibility_date: { type: "string" },
            usage_model: { type: "string" },
          },
          required: ["main_module"],
        }),
        makeOverlay(["main_module"]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/exceeding destination maxProperties=1/);

    // minProperties=2 cannot be guaranteed when only 1 required managed field is guaranteed
    expect(() =>
      compileWithForge(
        baseOpenApi({
          type: "object",
          minProperties: 2,
          properties: {
            main_module: { type: "string" },
            compatibility_date: { type: "string" },
            usage_model: { type: "string" },
          },
          required: ["main_module"],
        }),
        makeOverlay(["main_module"]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/below destination minProperties=2/);

    // maxProperties=3 fits 1 managed + 2 auto-carried fields and compiles cleanly
    const compiledOk = compileWithForge(
      baseOpenApi({
        type: "object",
        maxProperties: 3,
        minProperties: 1,
        properties: {
          main_module: { type: "string" },
          compatibility_date: { type: "string" },
          usage_model: { type: "string" },
        },
        required: ["main_module"],
      }),
      makeOverlay(["main_module"]),
      { forgePackageVersion: "0.4.0-test" },
    );
    expect(
      compiledOk.operations["POST /accounts/{account_id}/items/{id}/upload"]?.stateMapping
        ?.fullReplaceProjection?.autoCarryFields,
    ).toEqual(["compatibility_date", "usage_model"]);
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
          remediation: {
            dashboardPath: "/{account_id}",
            requiredPermissions: ["Workers"],
            enablementSummary: "Enable Workers",
            enablementSteps: ["Grant permission"],
          },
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

  it("excludes read-only subkeys from allowedSubkeys and checks compatibility against projected shape (1396-P9-2)", () => {
    const makeSpec = (writeSettingsSchema: Record<string, unknown>, readRequired?: string[]) =>
      makeSettingsReadWriteSpec({
        openapi: "3.1.0",
        title: "ReadOnly Subkey Projection Test",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "post",
        writeOperationId: "uploadItem",
        readResultSchema: {
          type: "object",
          properties: {
            settings: {
              type: "object",
              additionalProperties: false,
              ...(readRequired ? { required: readRequired } : {}),
              properties: {
                enabled: { type: "boolean" },
                config: { type: "integer", readOnly: true },
              },
            },
          },
        },
        writeSchema: {
          type: "object",
          additionalProperties: false,
          properties: { settings: writeSettingsSchema },
        },
      });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "readonly-subkey-projection",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
    });

    // Closed write schema (additionalProperties: false): readOnly "config" is stripped by allowedSubkeys
    const compiledClosed = compileWithForge(
      makeSpec({
        type: "object",
        additionalProperties: false,
        properties: {
          enabled: { type: "boolean" },
          config: { type: "string" },
        },
      }),
      overlay,
      { forgePackageVersion: "0.4.0-test" },
    );
    expect(
      compiledClosed.operations["POST /accounts/{account_id}/items/{id}/upload"]?.stateMapping
        ?.fullReplaceProjection?.fieldRules?.settings?.allowedSubkeys,
    ).toEqual(["enabled"]);

    // Open write schema (additionalProperties: true): no allowedSubkeys filter, so incompatible readOnly "config" fails
    expect(() =>
      compileWithForge(
        makeSpec({
          type: "object",
          additionalProperties: true,
          properties: {
            enabled: { type: "boolean" },
            config: { type: "string" },
          },
        }),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/settings\.config: read type "integer" is incompatible with write type\(s\) string/);

    // Closed write schema requiring "config": even if required on read, stripping readOnly "config" would drop a required write field -> fails
    expect(() =>
      compileWithForge(
        makeSpec(
          {
            type: "object",
            additionalProperties: false,
            required: ["config"],
            properties: {
              enabled: { type: "boolean" },
              config: { type: "string" },
            },
          },
          ["config"],
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/settings\.config: required by write schema but stripped as readOnly from read schema/);
  });

  it("rejects unconstrained read array without items when write array constrains items (1396-P9-3)", () => {
    const makeSpec = (readArraySchema: Record<string, unknown>) =>
      makeSettingsReadWriteSpec({
        openapi: "3.1.0",
        title: "Array Items Check Test",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "post",
        writeOperationId: "uploadItem",
        readResultSchema: { type: "object", properties: { tags: readArraySchema } },
        writeSchema: {
          type: "object",
          additionalProperties: false,
          properties: { tags: { type: "array", items: { type: "string" } } },
        },
      });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "array-items-check",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
    });

    // Omitted read `items` is unconstrained and must fail against write `items: { type: "string" }`
    expect(() =>
      compileWithForge(makeSpec({ type: "array" }), overlay, {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/tags\[\]: read schema has untyped value while write schema requires string/);

    // Explicitly typed read `items: { type: "string" }` compiles cleanly
    const compiledOk = compileWithForge(
      makeSpec({ type: "array", items: { type: "string" } }),
      overlay,
      { forgePackageVersion: "0.4.0-test" },
    );
    expect(
      compiledOk.operations["POST /accounts/{account_id}/items/{id}/upload"]?.stateMapping
        ?.fullReplaceProjection?.autoCarryFields,
    ).toEqual(["tags"]);
  });

  it("ignores upstream OpenAPI x-gatekeeper extensions absent from overlay.operations (1396-P10-1)", () => {
    const spec: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Untrusted Extension Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "OK" } },
          },
        },
        "/accounts/{account_id}/rogue": {
          delete: {
            operationId: "deleteRogue",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            "x-gatekeeper": {
              family: "Rogue",
              slice: "s",
              methodName: "deleteRogue",
              semantics: { access: "read", dataExposure: "metadata" },
            },
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };
    const overlay: GatekeeperOverlayDocument = {
      overlay: "untrusted-extension-check",
      slices: {
        s: {
          id: "s",
          title: "S",
          boundParams: ["account_id"],
          dualScope: { oauthScopes: ["workers-scripts:read"], apiTokenGroups: ["Workers Read"] },
          observerStrategy: "account-probe",
          remediation: {
            dashboardPath: "/{account_id}",
            requiredPermissions: ["Workers"],
            enablementSummary: "Enable Workers",
            enablementSteps: ["Grant permission"],
          },
        },
      },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Test",
          slice: "s",
          methodName: "listItems",
          semantics: { access: "read" as const, dataExposure: "metadata" as const },
        },
      },
    };

    const compiled = compileWithForge(spec, overlay, { forgePackageVersion: "0.4.0-test" });
    expect(Object.keys(compiled.operations)).toEqual(["GET /accounts/{account_id}/items"]);
    expect(compiled.operations["DELETE /accounts/{account_id}/rogue"]).toBeUndefined();
  });

  it("formats CloudflareUpstreamError with catalog route templates and omits unmatched concrete URLs (1396-P10-2)", () => {
    const secretQuery = "sk_query_secret_98765";
    const secretPath = "secret_worker_name_98765";
    const matchedUrl = `https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/workers/scripts/${secretPath}/settings?token=${secretQuery}`;
    const matchedClass = classifyCloudflareUpstreamError({
      status: 403,
      method: "GET",
      path: matchedUrl,
      body: { success: false, errors: [{ code: 10000, message: "denied" }] },
    });
    expect(matchedClass.routeTemplate).toBe("/accounts/{account_id}/workers/scripts/{script_name}/settings");
    const matchedErr = new CloudflareUpstreamError("GET", matchedUrl, matchedClass);
    expect(matchedErr.path).toBe("/accounts/{account_id}/workers/scripts/{script_name}/settings");
    expect(matchedErr.message).toContain("GET /accounts/{account_id}/workers/scripts/{script_name}/settings");
    expect(matchedErr.message).not.toContain(secretQuery);
    expect(matchedErr.message).not.toContain(secretPath);
    expect(matchedErr.toAgentErrorMessage()).not.toContain(secretQuery);
    expect(matchedErr.stack ?? "").not.toContain(secretQuery);

    const unmatchedUrl = `https://api.cloudflare.com/client/v4/unknown/${secretPath}?api_key=${secretQuery}`;
    const unmatchedClass = classifyCloudflareUpstreamError({
      status: 500,
      method: "GET",
      path: unmatchedUrl,
    });
    expect(unmatchedClass.routeTemplate).toBeUndefined();
    const unmatchedErr = new CloudflareUpstreamError("GET", unmatchedUrl, unmatchedClass);
    expect(unmatchedErr.path).toBeUndefined();
    expect(unmatchedErr.message).toContain("Cloudflare API GET failed");
    expect(unmatchedErr.message).not.toContain(secretQuery);
    expect(unmatchedErr.message).not.toContain(secretPath);
    expect(unmatchedErr.toAgentErrorMessage()).not.toContain(secretQuery);
    expect(unmatchedErr.stack ?? "").not.toContain(secretQuery);
  });

  it("validates projected minProperties after readOnly stripping and avoids omitEmptyObject on required fields (1396-P10-3)", () => {
    const makeSpec = (
      readConfigSchema: Record<string, unknown>,
      writeConfigSchema: Record<string, unknown>,
      configRequiredInWrite: boolean,
    ) =>
      makeSettingsReadWriteSpec({
        title: "Projected MinProperties Test",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "post",
        writeOperationId: "uploadItem",
        readResultSchema: {
          type: "object",
          required: ["config"],
          properties: { config: readConfigSchema },
        },
        writeSchema: {
          type: "object",
          ...(configRequiredInWrite ? { required: ["config"] } : {}),
          properties: { config: writeConfigSchema },
        },
      });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "projected-min-properties",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
    });

    // Sole populated key can be readOnly -> stripping it can yield {}, violating minProperties: 1
    expect(() =>
      compileWithForge(
        makeSpec(
          {
            type: "object",
            minProperties: 1,
            additionalProperties: false,
            properties: {
              created_on: { type: "string", readOnly: true },
              mode: { type: "string" },
            },
          },
          {
            type: "object",
            minProperties: 1,
            properties: {
              mode: { type: "string" },
            },
          },
          true,
        ),
        overlay,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/projected read schema does not guarantee/);

    // When a non-readOnly surviving key is required in readSchema, projection guarantees >= 1 key
    // and destination requires `config`, so `omitEmptyObject` must NOT be emitted.
    const compiledRequired = compileWithForge(
      makeSpec(
        {
          type: "object",
          minProperties: 1,
          required: ["mode"],
          additionalProperties: false,
          properties: {
            created_on: { type: "string", readOnly: true },
            mode: { type: "string" },
          },
        },
        {
          type: "object",
          minProperties: 1,
          required: ["mode"],
          additionalProperties: false,
          properties: {
            mode: { type: "string" },
          },
        },
        true,
      ),
      overlay,
      { forgePackageVersion: "0.4.0-test" },
    );
    const reqRule =
      compiledRequired.operations["POST /accounts/{account_id}/items/{id}/upload"]?.stateMapping
        ?.fullReplaceProjection?.fieldRules?.config;
    expect(reqRule?.omitEmptyObject).toBeUndefined();
    expect(reqRule?.allowedSubkeys).toEqual(["mode"]);

    // When destination allows omitting `config`, `omitEmptyObject` IS emitted.
    const compiledOptional = compileWithForge(
      makeSpec(
        {
          type: "object",
          properties: { mode: { type: "string" } },
        },
        {
          type: "object",
          properties: { mode: { type: "string" } },
        },
        false,
      ),
      overlay,
      { forgePackageVersion: "0.4.0-test" },
    );
    expect(
      compiledOptional.operations["POST /accounts/{account_id}/items/{id}/upload"]?.stateMapping
        ?.fullReplaceProjection?.fieldRules?.config?.omitEmptyObject,
    ).toBe(true);
  });

  it("collects Forge-sensitive request headers in sensitiveFields and enforces writeOnlyRedaction (1396-P11-1)", () => {
    const headerSpec = {
      openapi: "3.1.0",
      info: { title: "Sensitive Header Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items/{id}/rotate": {
          post: {
            operationId: "rotateItem",
            parameters: [
              {
                name: "account_id",
                in: "path",
                required: true,
                schema: { type: "string" },
              },
              {
                name: "id",
                in: "path",
                required: true,
                schema: { type: "string" },
              },
              {
                name: "X-Secret-Header",
                in: "header",
                required: true,
                schema: {
                  type: "string",
                  "x-forge-sensitive": true,
                },
              },
            ],
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { ok: { type: "boolean" } } },
                  },
                },
              },
            },
          },
        },
      },
    };
    const baseOverlay = (withRedaction: boolean): GatekeeperOverlayDocument => ({
      overlay: "sensitive-header-test",
      slices: { s: makeTestSlice("s", { boundParams: ["account_id"], observerStrategy: "account-probe" }) },
      operations: {
        "POST /accounts/{account_id}/items/{id}/rotate": makeTestWriteOp({
          slice: "s",
          family: "Test",
          methodName: "rotateItem",
          actionKind: { tag: "test.item.rotate", label: "Rotate item" },
          delivery: "continue-with-simulation",
          ...(withRedaction
            ? {
                writeOnlyRedaction: {
                  fields: ["X-Secret-Header"],
                  redactInApprovalCard: true,
                  redactInLogsAndErrors: true,
                  redactedFormat: "length-only",
                  neverReadBack: true,
                },
              }
            : {}),
        }),
      },
    });

    expect(() =>
      compileWithForge(headerSpec, baseOverlay(false), { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/accepts Forge-sensitive request fields \(X-Secret-Header\) and must declare writeOnlyRedaction/);

    const compiled = compileWithForge(headerSpec, baseOverlay(true), {
      forgePackageVersion: "0.4.0-test",
    });
    expect(
      compiled.operations["POST /accounts/{account_id}/items/{id}/rotate"]?.sensitiveFields,
    ).toContain("X-Secret-Header");
  });

  it("checks write oneOf exclusivity against the projected read shape after stripping readOnly keys (1396-P11-2)", () => {
    const makeSpec = (siblingRequiresDebug: boolean) =>
      makeSettingsReadWriteSpec({
        openapi: "3.1.0",
        title: "Projected OneOf Exclusivity Test",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "post",
        writeOperationId: "uploadItem",
        readResultSchema: {
          type: "object",
          properties: {
            config: {
              type: "object",
              additionalProperties: false,
              required: ["mode", "debug"],
              properties: {
                mode: { type: "string", enum: ["normal"] },
                debug: { type: "boolean", readOnly: true },
              },
            },
          },
        },
        writeSchema: {
          type: "object",
          properties: {
            config: {
              oneOf: [
                {
                  type: "object",
                  additionalProperties: false,
                  required: ["mode"],
                  properties: { mode: { type: "string", enum: ["normal"] } },
                },
                {
                  type: "object",
                  additionalProperties: false,
                  required: siblingRequiresDebug ? ["mode", "debug"] : ["mode"],
                  properties: {
                    mode: { type: "string", enum: ["normal"] },
                    debug: { type: "boolean" },
                  },
                },
              ],
            },
          },
        },
      });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "projected-oneof-exclusivity",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
    });

    // After stripping readOnly `debug`, projected `{ mode: "normal" }` matches BOTH oneOf branches
    // when the second branch leaves `debug` optional, so compilation must fail.
    expect(() =>
      compileWithForge(makeSpec(false), overlay, { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/cannot be proven to match exactly one of 2 write oneOf branches/);

    // When the second branch requires `debug`, projected `{ mode: "normal" }` (with `debug` stripped)
    // is provably disjoint from the second branch and compiles cleanly.
    const compiled = compileWithForge(makeSpec(true), overlay, {
      forgePackageVersion: "0.4.0-test",
    });
    expect(
      compiled.operations["POST /accounts/{account_id}/items/{id}/upload"]?.stateMapping
        ?.fullReplaceProjection?.fieldRules?.config?.allowedSubkeys,
    ).toEqual(["mode"]);
  });

  it("does not emit a closed allowedSubkeys list when write schema omits additionalProperties (1396-P11-3)", () => {
    const limitsSchema = {
      type: "object",
      properties: { limits: { type: "object", properties: { cpu_ms: { type: "integer" } } } },
    };
    const spec = makeSettingsReadWriteSpec({
      openapi: "3.1.0",
      title: "Omitted AdditionalProperties Test",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "post",
      writeOperationId: "uploadItem",
      readResultSchema: limitsSchema,
      writeSchema: limitsSchema,
    });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "omitted-additional-properties",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
    });

    const compiled = compileWithForge(spec, overlay, TEST_FORGE_COMPILE_OPTIONS);
    const limitsRule =
      compiled.operations["POST /accounts/{account_id}/items/{id}/upload"]?.stateMapping
        ?.fullReplaceProjection?.fieldRules?.limits;
    expect(limitsRule?.allowedSubkeys).toBeUndefined();

    // Also verify the committed pinned Workers upload spec preserves extra `limits` keys
    // because `limits` omits `additionalProperties` on both read and write schemas.
    const pinnedLimitsRule =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]
        ?.stateMapping?.fullReplaceProjection?.fieldRules?.limits;
    expect(pinnedLimitsRule?.allowedSubkeys).toBeUndefined();
  });

  it("keeps HTTP 401 indeterminate even when a Workers slice error code like 10023 is present (#1396-P12-1)", () => {
    const auth401With10023 = classifyCloudflareUpstreamError({
      status: 401,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-worker",
      body: { success: false, errors: [{ code: 10023, message: "Authentication error" }] },
      slice: CF_SLICES["worker-script"],
      boundValues: {
        account_id: "0123456789abcdef0123456789abcdef",
        script_name: "my-worker",
      },
    });
    expect(auth401With10023.kind).toBe("authentication_failed");
    expect(auth401With10023.action).toBe("reconnect_token");
    expect(auth401With10023.observerIndeterminate).toBe(true);
    expect(auth401With10023.codes).toEqual([10023]);

    const auth401With9109 = classifyCloudflareUpstreamError({
      status: 401,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-worker",
      body: { success: false, errors: [{ code: 9109, message: "Unauthorized" }] },
      slice: CF_SLICES["worker-script"],
      boundValues: {
        account_id: "0123456789abcdef0123456789abcdef",
        script_name: "my-worker",
      },
    });
    expect(auth401With9109.kind).toBe("authentication_failed");
    expect(auth401With9109.observerIndeterminate).toBe(true);
    expect(auth401With9109.codes).toEqual([9109]);

    const perm403With10023 = classifyCloudflareUpstreamError({
      status: 403,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-worker",
      body: { success: false, errors: [{ code: 10023, message: "Forbidden" }] },
      slice: CF_SLICES["worker-script"],
      boundValues: {
        account_id: "0123456789abcdef0123456789abcdef",
        script_name: "my-worker",
      },
    });
    expect(perm403With10023.kind).toBe("missing_permission");
    expect(perm403With10023.observerIndeterminate).toBe(false);
    expect(perm403With10023.matchedCode).toBe(10023);

    const rateLimited401 = classifyCloudflareUpstreamError({
      status: 401,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-worker",
      body: { success: false, errors: [{ code: 971, message: "Rate limited" }] },
      slice: CF_SLICES["worker-script"],
      boundValues: {
        account_id: "0123456789abcdef0123456789abcdef",
        script_name: "my-worker",
      },
    });
    expect(rateLimited401.kind).toBe("rate_limited");
    expect(rateLimited401.retryable).toBe(true);
    expect(rateLimited401.observerIndeterminate).toBe(true);
  });

  it("checks request-body oneOf exclusivity against the projected emitted payload after stripping readOnly subkeys (#1396-P12-2)", () => {
    const spec = makeSettingsReadWriteSpec({
      title: "Projected oneOf Exclusivity Test",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "post",
      writeOperationId: "uploadItem",
      readResultSchema: {
        type: "object",
        required: ["config"],
        properties: {
          config: {
            type: "object",
            required: ["mode", "debug"],
            properties: {
              mode: { type: "string", enum: ["normal"] },
              debug: { type: "boolean", readOnly: true },
            },
            additionalProperties: false,
          },
        },
      },
      writeSchema: {
        oneOf: [
          {
            type: "object",
            required: ["config"],
            properties: {
              config: {
                type: "object",
                required: ["mode"],
                properties: { mode: { type: "string", enum: ["normal"] } },
                additionalProperties: false,
              },
            },
            additionalProperties: false,
          },
          {
            type: "object",
            required: ["config"],
            properties: {
              config: {
                type: "object",
                required: ["mode"],
                properties: {
                  mode: { type: "string", enum: ["normal"] },
                  extra: { type: "string" },
                },
                additionalProperties: false,
              },
            },
            additionalProperties: false,
          },
        ],
      },
    });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "projected-oneof-exclusivity",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
    });

    expect(() => compileWithForge(spec, overlay, TEST_FORGE_COMPILE_OPTIONS)).toThrow(
      /cannot be proven to match exactly one branch/i,
    );
  });

  it("names only Workers Observability Read in account-observability remediation (#1396-P12-3)", () => {
    expect(CF_SLICES["account-observability"].remediation.requiredPermissions).toEqual([
      "Account: Workers Observability: Read",
    ]);
  });

  it("preserves upstream x-forge-require-confirmation even when x-forge-aliases sorts first (#1396-P13-1)", () => {
    const spec: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Alias Confirm Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          put: {
            operationId: "updateWidget",
            summary: "Update a widget",
            "x-forge-group-name": "widgets",
            "x-forge-method-name": "update",
            "x-forge-require-confirmation": "This mutates a widget.",
            "x-forge-aliases": [
              { "x-forge-group-name": "aaa_aliases", "x-forge-method-name": "alias_update" },
            ],
            parameters: [
              ...ACCOUNT_PATH_PARAMS,
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: jsonRequestBody({ type: "object", properties: { name: { type: "string" } } }),
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const overlay: GatekeeperOverlayDocument = {
      overlay: "1.0.0",
      slices: { s: makeTestSlice("s", { boundParams: ["account_id"], observerStrategy: "account-probe" }) },
      operations: {
        "PUT /accounts/{account_id}/widgets/{widget_id}": makeTestWriteOp({
          slice: "s",
          family: "Test",
          methodName: "updateWidget",
          actionKind: { tag: "test.widget.update", label: "Update widget" },
          delivery: "continue-with-simulation",
          autoApprovable: true,
        }),
      },
    };

    const compiled = compileWithForge(spec, overlay, TEST_FORGE_COMPILE_OPTIONS);
    const action = compiled.actions["test.widget.update"];
    expect(action).toBeDefined();
    expect(action!.forgeRequiresConfirmation).toBe(true);
    expect(action!.clampedByForgeConfirmation).toBe(true);
    expect(action!.autoApprovable).toBe(false);
    expect(compiled.operations["PUT /accounts/{account_id}/widgets/{widget_id}"]!.confirmation).toBe(
      "This mutates a widget.",
    );
  });

  it("enforces destination object required constraints even when write schema omits type (#1396-P13-2)", () => {
    const spec: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Typeless Object Constraint Test", version: "1.0.0" },
      paths: {
        [DEFAULT_ITEM_SETTINGS_PATH]: {
          get: {
            operationId: "getItemSettings",
            responses: jsonOkResponse({
              type: "object",
              properties: { limits: { type: "object", properties: { subrequests: { type: "integer" } } } },
            }),
          },
        },
        [DEFAULT_ITEM_UPLOAD_PATH]: {
          post: {
            operationId: "uploadItem",
            requestBody: jsonRequestBody({
              type: "object",
              properties: {
                // Intentionally omits `type: "object"` while declaring `required`.
                limits: {
                  required: ["cpu_ms"],
                  properties: { cpu_ms: { type: "integer" }, subrequests: { type: "integer" } },
                },
              },
            }),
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
      /limits\.cpu_ms: required by write schema but absent from read schema/i,
    );
  });

  it("rejects non-ASCII wire field names instead of lossily mutating them during catalog rendering (#1396-P13-3)", () => {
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
    const uploadOps = [
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!,
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"]!,
    ];
    for (const uploadOp of uploadOps) {
      const evalTopLevel = evaluateCompiledOperationPolicy(
        uploadOp,
        {
          keepBindings: true,
          liveRuntimeKnown: true,
          runtimeChangedKeys: [],
          clearedRuntimeKeys: [],
          previewsEnabledKnown: true,
          previewsEnabled: false,
          future_feature_flag: { enabled: true },
        },
        CLOUDFLARE_DYNAMIC_EVALUATORS,
      );
      expect(evalTopLevel.autoApprovable).toBe(false);
      expect(evalTopLevel.escalationReason).toContain("unrecognized runtime setting");

      const evalNested = evaluateCompiledOperationPolicy(
        uploadOp,
        {
          keepBindings: true,
          liveRuntimeKnown: true,
          runtimeChangedKeys: [],
          clearedRuntimeKeys: [],
          previewsEnabledKnown: true,
          previewsEnabled: false,
          settings: { future_nested_setting: "on" },
        },
        CLOUDFLARE_DYNAMIC_EVALUATORS,
      );
      expect(evalNested.autoApprovable).toBe(false);
      expect(evalNested.escalationReason).toContain("unrecognized runtime setting");

      const evalEffective = evaluateCompiledOperationPolicy(
        uploadOp,
        {
          keepBindings: true,
          liveRuntimeKnown: true,
          runtimeChangedKeys: [],
          clearedRuntimeKeys: [],
          previewsEnabledKnown: true,
          previewsEnabled: false,
          effectiveRuntimeSettings: { future_effective_setting: "on" },
        },
        CLOUDFLARE_DYNAMIC_EVALUATORS,
      );
      expect(evalEffective.autoApprovable).toBe(false);
      expect(evalEffective.escalationReason).toContain("unrecognized runtime setting");
    }
  });

  it("checks every read-schema union branch including additionalProperties before auto-carrying (1396-P14-2)", () => {
    const spec: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Union Read Branch AdditionalProperties Test", version: "1.0.0" },
      paths: {
        [DEFAULT_ITEM_SETTINGS_PATH]: {
          get: {
            operationId: "getItemSettings",
            responses: jsonOkResponse({
              type: "object",
              oneOf: [
                {
                  type: "object",
                  properties: { usage_model: { type: "string", enum: ["standard"] } },
                  additionalProperties: false,
                },
                { type: "object", properties: {}, additionalProperties: true },
              ],
            }),
          },
        },
        [DEFAULT_ITEM_UPLOAD_PATH]: {
          post: {
            operationId: "uploadItem",
            requestBody: jsonRequestBody({
              type: "object",
              properties: { usage_model: { type: "string", enum: ["standard"] } },
              additionalProperties: false,
            }),
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "1.0.0",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
      writeOpOverrides: { autoApprovable: true },
    });

    expect(() => compileWithForge(spec, overlay, TEST_FORGE_COMPILE_OPTIONS)).toThrow(
      /incompatible read\/write OpenAPI schemas/i,
    );
  });

  it("treats unexpected 4xx probe failures such as HTTP 405 as observerIndeterminate (1396-P14-3)", () => {
    const accountId = "0123456789abcdef0123456789abcdef";
    const telemetrySlice = CF_SLICES["workers-observability"];
    const methodNotAllowed = classifyCloudflareUpstreamError({
      status: 405,
      method: "POST",
      path: `/accounts/${accountId}/workers/observability/telemetry/keys`,
      body: {},
      slice: telemetrySlice,
      boundValues: { account_id: accountId },
    });
    expect(methodNotAllowed.kind).toBe("invalid_request");
    expect(methodNotAllowed.retryable).toBe(false);
    expect(methodNotAllowed.observerIndeterminate).toBe(true);

    const badRequest = classifyCloudflareUpstreamError({
      status: 400,
      method: "POST",
      path: `/accounts/${accountId}/workers/observability/telemetry/keys`,
      body: {},
      slice: telemetrySlice,
      boundValues: { account_id: accountId },
    });
    expect(badRequest.kind).toBe("invalid_request");
    expect(badRequest.retryable).toBe(false);
    expect(badRequest.observerIndeterminate).toBe(true);

    // True permission/not-found denials remain definitive (not indeterminate).
    const forbidden = classifyCloudflareUpstreamError({
      status: 403,
      method: "POST",
      path: `/accounts/${accountId}/workers/observability/telemetry/keys`,
      body: { success: false, errors: [{ code: 9109, message: "Unauthorized" }] },
      slice: telemetrySlice,
      boundValues: { account_id: accountId },
    });
    expect(forbidden.kind).toBe("missing_permission");
    expect(forbidden.observerIndeterminate).toBe(false);
  });

  it("selects write requestBody schema from declared requestCodec and rejects missing/ambiguous media types (1396-P15-1)", () => {
    const makeSpec = (content: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.0.3",
      info: { title: "Codec Selection API", version: "1.0.0" },
      paths: {
        [DEFAULT_ITEM_SETTINGS_PATH]: {
          get: {
            operationId: "items_get_settings",
            parameters: ITEM_PATH_PARAMS,
            responses: jsonResultResponse({ type: "object", properties: { flag: { type: "string" } } }),
          },
        },
        [DEFAULT_ITEM_UPLOAD_PATH]: {
          post: {
            operationId: "items_upload",
            parameters: ITEM_PATH_PARAMS,
            requestBody: { required: true, content },
            responses: { "200": { description: "OK" } },
          },
        },
      },
    });
    const makeOverlay = (requestCodec?: "json" | "multipart") =>
      makeSettingsReadWriteOverlay({
        overlay: "1.0.0",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "POST",
        writeOpOverrides: {
          semantics: {
            access: "write",
            dataExposure: "content",
            ...(requestCodec ? { requestCodec } : {}),
          },
          blobTransport: makeMultipartBlobTransport(),
          autoApprovable: true,
        },
      });

    // Compatible JSON + incompatible multipart: multipart codec MUST check multipart/form-data and reject.
    const dualContent = {
      "application/json": { schema: { type: "object", properties: { flag: { type: "string" } } } },
      "multipart/form-data": { schema: { type: "object", properties: { flag: { type: "integer" } } } },
    };
    expect(() =>
      compileWithForge(makeSpec(dualContent), makeOverlay("multipart"), TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/incompatible read\/write OpenAPI schemas/i);

    // Same dual content with json codec checks application/json and succeeds.
    expect(() =>
      compileWithForge(makeSpec(dualContent), makeOverlay("json"), TEST_FORGE_COMPILE_OPTIONS),
    ).not.toThrow();

    // Missing media type for declared multipart codec is rejected.
    expect(() =>
      compileWithForge(
        makeSpec({ "application/json": dualContent["application/json"] }),
        makeOverlay("multipart"),
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/no matching media type/i);

    // Multiple media types without a declared requestCodec are rejected as ambiguous.
    expect(() =>
      compileWithForge(makeSpec(dualContent), makeOverlay(undefined), TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/multiple requestBody media types/i);
  });

  it("does not infer object-only read type from properties alone (1396-P15-2)", () => {
    const spec = makeSettingsReadWriteSpec({
      title: "Untyped Properties API",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "post",
      writeOperationId: "items_upload",
      readResultSchema: {
        type: "object",
        // No `type`: JSON Schema permits scalars as well as objects.
        properties: { cfg: { properties: { max: { type: "integer" } } } },
      },
      writeSchema: {
        type: "object",
        properties: { cfg: { type: "object", properties: { max: { type: "integer" } } } },
      },
    });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "1.0.0",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
      writeOpOverrides: {
        semantics: { access: "write", dataExposure: "content", requestCodec: "json" },
        autoApprovable: true,
      },
    });

    expect(() => compileWithForge(spec, overlay, TEST_FORGE_COMPILE_OPTIONS)).toThrow(
      /read schema has untyped value while write schema requires object/i,
    );
  });

  it("fails closed on boolean false write schemas and items: false (1396-P16-2)", () => {
    const baseOverlay = makeSettingsReadWriteOverlay({
      overlay: "1.0.0",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
      writeOpOverrides: {
        semantics: { access: "write", dataExposure: "content", requestCodec: "json" },
        autoApprovable: true,
      },
    });
    const compilePair = (readProp: unknown, writeProp: unknown) =>
      compileWithForge(
        makeSettingsReadWriteSpec({
          openapi: "3.1.0",
          title: "Bool Schema Test",
          writePath: DEFAULT_ITEM_UPLOAD_PATH,
          writeMethod: "post",
          writeOperationId: "items_upload",
          readResultSchema: { type: "object", properties: { cfg: readProp } },
          writeSchema: { type: "object", properties: { cfg: writeProp } },
        }),
        baseOverlay,
        TEST_FORGE_COMPILE_OPTIONS,
      );

    // Case 1: write property schema is boolean `false`.
    expect(() => compilePair({ type: "string" }, false)).toThrow(
      /unsatisfiable|boolean schema false/i,
    );

    // Case 2: write array schema has `items: false` while read allows non-empty string arrays.
    expect(() =>
      compilePair({ type: "array", items: { type: "string" } }, { type: "array", items: false }),
    ).toThrow(/unsatisfiable|boolean schema false/i);
  });

  it("compares enum values structurally regardless of object key order (1396-P16-3)", () => {
    const spec = makeSettingsReadWriteSpec({
      openapi: "3.1.0",
      title: "Enum Structural Equality Test",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "post",
      writeOperationId: "items_upload",
      readResultSchema: {
        type: "object",
        properties: { cfg: { type: "object", enum: [{ a: 1, b: 2 }] } },
      },
      writeSchema: {
        oneOf: [
          { type: "object", properties: { cfg: { type: "object", enum: [{ a: 1, b: 2 }] } } },
          { type: "object", properties: { cfg: { type: "object", enum: [{ b: 2, a: 1 }] } } },
        ],
      },
    });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "1.0.0",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
      writeOpOverrides: {
        semantics: { access: "write", dataExposure: "content", requestCodec: "json" },
        autoApprovable: true,
      },
    });

    // Because `{ a: 1, b: 2 }` and `{ b: 2, a: 1 }` are structurally equal, both oneOf branches
    // match and the compiler must reject rather than treating them as disjoint.
    expect(() => compileWithForge(spec, overlay, TEST_FORGE_COMPILE_OPTIONS)).toThrow(
      /oneOf.*cannot be proven to match exactly one/i,
    );
  });

  it("derives dtsSignature body type from the requestCodec-selected media type (1396-P16-4)", () => {
    const spec: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Codec DTS Signature Test", version: "1.0.0" },
      paths: {
        [DEFAULT_ITEM_UPLOAD_PATH]: {
          post: {
            operationId: "items_upload",
            parameters: ITEM_PATH_PARAMS,
            requestBody: {
              required: true,
              content: {
                "application/json": { schema: { type: "object", properties: { name: { type: "string" } } } },
                "multipart/form-data": { schema: { type: "object", properties: { metadata: { type: "string" } } } },
              },
            },
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };
    const overlay: GatekeeperOverlayDocument = {
      overlay: "1.0.0",
      slices: { s: makeTestSlice("s", { boundParams: ["account_id"], observerStrategy: "account-probe" }) },
      operations: {
        [`POST ${DEFAULT_ITEM_UPLOAD_PATH}`]: makeTestWriteOp({
          slice: "s",
          family: "Test",
          methodName: "uploadItem",
          semantics: { access: "write", dataExposure: "content", requestCodec: "multipart" },
          blobTransport: makeMultipartBlobTransport(),
          delivery: "continue-with-simulation",
          autoApprovable: true,
        }),
      },
    };

    const compiled = compileWithForge(spec, overlay, TEST_FORGE_COMPILE_OPTIONS);
    const op = compiled.operations[`POST ${DEFAULT_ITEM_UPLOAD_PATH}`];
    // Even though application/json is listed first in OpenAPI, requestCodec is "multipart"
    // so dtsSignature must type body as string, not Record<string, unknown>.
    expect(op?.dtsSignature).toBe("uploadItem(params: { id: string; body: string }): Promise<unknown>");
  });

  it("requires verified static-asset preservation before auto-approving worker-version-upload (1396-P17-1)", () => {
    const uploadOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!;
    const baseSafe = {
      keepBindings: true,
      bindings_inherit: "strict",
      liveBindingsKnown: true,
      removedInheritedBindingCount: 0,
      liveRuntimeKnown: true,
      runtimeChangedKeys: [],
      clearedRuntimeKeys: [],
      previewsEnabledKnown: true,
      previewsEnabled: false,
    };

    // Without keep_assets or verified liveAssetsKnown + hasLiveAssets: false -> fails closed.
    const unverifiedAssets = evaluateCompiledOperationPolicy(
      uploadOp,
      baseSafe,
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(unverifiedAssets.autoApprovable).toBe(false);
    expect(unverifiedAssets.actionKind?.tag).toBe("worker.version.upload_config");
    expect(unverifiedAssets.escalationReason).toContain("static assets preservation");

    // Explicit keep_assets: false -> fails closed even if liveAssetsKnown is false.
    const explicitDrop = evaluateCompiledOperationPolicy(
      uploadOp,
      { ...baseSafe, keep_assets: false },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(explicitDrop.autoApprovable).toBe(false);
    expect(explicitDrop.escalationReason).toContain("drops inherited static assets");

    // Known live assets without keep_assets: true -> fails closed.
    const knownAssetsWithoutKeep = evaluateCompiledOperationPolicy(
      uploadOp,
      { ...baseSafe, liveAssetsKnown: true, hasLiveAssets: true },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(knownAssetsWithoutKeep.autoApprovable).toBe(false);
    expect(knownAssetsWithoutKeep.escalationReason).toContain("omits keep_assets: true");

    // Non-boolean keep_assets -> fails closed.
    const badKeepAssets = evaluateCompiledOperationPolicy(
      uploadOp,
      { ...baseSafe, keep_assets: "true" },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(badKeepAssets.autoApprovable).toBe(false);
    expect(badKeepAssets.escalationReason).toContain("non-boolean keep_assets");

    // Verified no live assets (liveAssetsKnown: true, hasLiveAssets: false) stays auto-approvable.
    const verifiedNoAssets = evaluateCompiledOperationPolicy(
      uploadOp,
      { ...baseSafe, liveAssetsKnown: true, hasLiveAssets: false },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(verifiedNoAssets.autoApprovable).toBe(true);

    // Explicit keep_assets: true stays auto-approvable even when Worker has live assets.
    const preservedAssets = evaluateCompiledOperationPolicy(
      uploadOp,
      { ...baseSafe, keep_assets: true, liveAssetsKnown: true, hasLiveAssets: true },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(preservedAssets.autoApprovable).toBe(true);
  });

  it("preserves outer oneOf exclusivity through writePropertyPaths projection (1396-P17-2)", () => {
    const metadataSchema = {
      type: "object",
      properties: { main_module: { type: "string" }, tag: { type: "string" } },
      required: ["main_module"],
    };
    const overlappingSpec: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Outer OneOf Test", version: "1.0.0" },
      paths: {
        [DEFAULT_ITEM_SETTINGS_PATH]: {
          get: {
            operationId: "items_get_settings",
            responses: jsonResultResponse({ type: "object", properties: { tag: { type: "string" } } }),
          },
        },
        [DEFAULT_ITEM_UPLOAD_PATH]: {
          post: {
            operationId: "items_upload",
            requestBody: multipartRequestBody({
              oneOf: [
                { type: "object", properties: { metadata: metadataSchema } },
                { type: "object", properties: { metadata: metadataSchema } },
              ],
            }),
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "1.0.0",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
      managedFields: ["main_module"],
      fullReplace: { writePropertyPath: "metadata" },
      writeOpOverrides: {
        methodName: "uploadItem",
        semantics: { access: "write", dataExposure: "content", requestCodec: "multipart" },
        blobTransport: makeMultipartBlobTransport(),
        delivery: "continue-with-simulation",
        autoApprovable: true,
      },
    });

    expect(() => compileWithForge(overlappingSpec, overlay, TEST_FORGE_COMPILE_OPTIONS)).toThrow(
      /oneOf/,
    );
  });

  it("rejects verifiedSpecOmissions as soon as the destination declares the field even as readOnly (1396-P17-3)", () => {
    const openApiWithReadOnlyDestinationField = {
      openapi: "3.0.3",
      info: { title: "ReadOnly Destination Field", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items/{id}/settings": {
          get: {
            operationId: "items_get_settings",
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        result: {
                          type: "object",
                          properties: {
                            limits: { type: "object", properties: { max: { type: "integer" } } },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/items/{id}/upload-a": {
          post: {
            operationId: "items_upload_a",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      managed: { type: "string" },
                      limits: {
                        type: "object",
                        readOnly: true,
                        properties: { max: { type: "integer" } },
                      },
                    },
                    required: ["managed"],
                  },
                },
              },
            },
            responses: { "200": { description: "ok" } },
          },
        },
        "/accounts/{account_id}/items/{id}/upload-b": {
          post: {
            operationId: "items_upload_b",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      managed: { type: "string" },
                      limits: { type: "object", properties: { max: { type: "integer" } } },
                    },
                    required: ["managed"],
                  },
                },
              },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };

    expect(() =>
      compileWithForge(
        openApiWithReadOnlyDestinationField,
        makePerDestOverlay({
          limits: {
            reason: "Borrowed from upload-b before upload-a declared limits",
            schemaFromWriteOperation: "POST /accounts/{account_id}/items/{id}/upload-b",
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/already declared in destination/);
  });

  it("escalates unreadable write fields like containers even when liveRuntimeKnown is true and runtimeChangedKeys is empty (1396-P18-1)", () => {
    const createWorkerVersionOp = CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"];
    expect(createWorkerVersionOp).toBeDefined();
    expect(createWorkerVersionOp?.stateMapping?.fullReplaceProjection?.unreadableWriteFields).toContain("containers");
    const res = evaluateCompiledOperationPolicy(
      createWorkerVersionOp!,
      {
        previewsEnabled: false,
        keepBindings: true,
        liveAssetsKnown: true,
        hasLiveAssets: false,
        liveRuntimeKnown: true,
        runtimeChangedKeys: [],
        clearedRuntimeKeys: [],
        containers: [{ class_name: "Container" }],
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(res.autoApprovable).toBe(false);
    expect(res.delivery).toBe("await-decision");
    expect(res.policyHints.effect).toBe("modify");
    expect(res.escalationReason).toContain("changes containers");
  });

  it("redacts previews_base_config.env secret fields on createWorker (1396-P18-2)", () => {
    const createWorkerOp = CF_OPERATIONS["POST /accounts/{account_id}/workers/workers"];
    expect(createWorkerOp).toBeDefined();
    expect(createWorkerOp?.sensitiveFields).toEqual(
      expect.arrayContaining([
        "previews_base_config.env.*.key_base64",
        "previews_base_config.env.*.key_jwk",
        "previews_base_config.env.*.text",
      ]),
    );
    expect(createWorkerOp?.writeOnlyRedaction?.redactInApprovalCard).toBe(true);
    expect(createWorkerOp?.writeOnlyRedaction?.redactInLogsAndErrors).toBe(true);
    expect(createWorkerOp?.writeOnlyRedaction?.neverReadBack).toBe(true);
  });

  it("compares object enum values after stripping projected readOnly subkeys (1396-P18-4)", () => {
    const makeReadOnlyEnumSpec = (writeEnum: unknown[]) =>
      makeSettingsReadWriteSpec({
        title: "ReadOnly Enum Subkey",
        writePath: DEFAULT_ITEM_UPLOAD_PATH,
        writeMethod: "post",
        writeOperationId: "items_upload",
        readResultSchema: {
          type: "object",
          properties: {
            profile: {
              type: "object",
              additionalProperties: false,
              properties: {
                mode: { type: "string" },
                computed_id: { type: "string", readOnly: true },
              },
              enum: [{ mode: "fast", computed_id: "srv-1" }],
            },
          },
        },
        writeSchema: {
          type: "object",
          required: ["managed"],
          properties: {
            managed: { type: "string" },
            profile: {
              type: "object",
              additionalProperties: false,
              properties: { mode: { type: "string" } },
              enum: writeEnum,
            },
          },
        },
      });
    const overlay = makeSettingsReadWriteOverlay({
      overlay: "readonly-enum-projection",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
      managedFields: ["managed"],
      writeOpOverrides: { delivery: "continue-with-simulation", autoApprovable: true },
    });

    // Stripping readOnly `computed_id` turns `{ mode: "fast", computed_id: "srv-1" }` into `{ mode: "fast" }`,
    // which is NOT in the write schema's enum `[{ mode: "fast", computed_id: "srv-1" }]`.
    expect(() =>
      compileWithForge(
        makeReadOnlyEnumSpec([{ mode: "fast", computed_id: "srv-1" }]),
        overlay,
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/read enum value.*not allowed by write schema/);

    // When the write schema allows the projected value `{ mode: "fast" }`, compilation succeeds.
    expect(() =>
      compileWithForge(
        makeReadOnlyEnumSpec([{ mode: "fast" }]),
        overlay,
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).not.toThrow();
  });

  it("escalates assets and containers on multipart upload even with empty runtimeChangedKeys (1396-P19-1)", () => {
    const multipartUploadOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"];
    expect(multipartUploadOp).toBeDefined();
    const basePayload = {
      keep_bindings: true,
      keep_assets: true,
      previewsEnabledKnown: true,
      previewsEnabled: false,
      liveRuntimeKnown: true,
      runtimeChangedKeys: [],
      clearedRuntimeKeys: [],
    };
    const assetsEval = evaluateCompiledOperationPolicy(
      multipartUploadOp,
      { ...basePayload, assets: { jwt: "tok", config: { html_handling: "auto-trailing-slash" } } },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(assetsEval.autoApprovable).toBe(false);
    expect(assetsEval.actionKind?.tag).toBe("worker.version.upload_config");
    expect(assetsEval.policyHints.effect).toBe("modify");
    expect(assetsEval.escalationReason).toContain("changes assets");

    const containersEval = evaluateCompiledOperationPolicy(
      multipartUploadOp,
      { ...basePayload, containers: [{ class_name: "MyContainer" }] },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(containersEval.autoApprovable).toBe(false);
    expect(containersEval.actionKind?.tag).toBe("worker.version.upload_config");
    expect(containersEval.policyHints.effect).toBe("modify");
    expect(containersEval.escalationReason).toContain("changes containers");
  });

  it("rejects verifiedSpecOmissions borrowing a readOnly or writeOnly schema (1396-P19-2)", () => {
    const openApiWithReadOnlyBorrowed: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Borrowed ReadOnly Schema Test", version: "1.0.0" },
      paths: {
        [DEFAULT_ITEM_SETTINGS_PATH]: {
          get: {
            operationId: "getItemSettings",
            responses: jsonResultResponse({
              type: "object",
              properties: { managed: { type: "string" }, borrowed: { type: "string" } },
            }),
          },
        },
        [DEFAULT_ITEM_UPLOAD_PATH]: {
          post: {
            operationId: "uploadItem",
            requestBody: jsonRequestBody({ type: "object", properties: { managed: { type: "string" } } }),
            responses: { "200": { description: "OK" } },
          },
        },
        "/accounts/{account_id}/items/{id}/ref-upload": {
          post: {
            operationId: "refUploadItem",
            requestBody: jsonRequestBody({
              type: "object",
              properties: {
                managed: { type: "string" },
                borrowed: { type: "string", readOnly: true },
              },
            }),
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };
    const baseOverlay = makeSettingsReadWriteOverlay({
      overlay: "borrowed-readonly-omission",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
      managedFields: ["managed"],
      fullReplace: {
        verifiedSpecOmissions: {
          borrowed: {
            reason: "Test borrowed readOnly field",
            schemaFromWriteOperation: "POST /accounts/{account_id}/items/{id}/ref-upload",
          },
        },
      },
      writeOpOverrides: { delivery: "continue-with-simulation", autoApprovable: true },
    });
    const overlay: GatekeeperOverlayDocument = {
      ...baseOverlay,
      operations: {
        ...baseOverlay.operations,
        "POST /accounts/{account_id}/items/{id}/ref-upload": makeTestWriteOp({
          methodName: "refUpload",
          actionKind: { tag: "items.ref_upload", label: "Ref Upload" },
        }),
      },
    };
    expect(() =>
      compileWithForge(openApiWithReadOnlyBorrowed, overlay, TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/marked readOnly/);
  });

  it("classifies telemetry query and values as content exposure and keeps code 10021 guidance operation-neutral (1396-P19-3,5)", () => {
    const queryAction = CF_ACTIONS["observability.telemetry_query.save"];
    expect(queryAction?.policyHints.dataExposure).toBe("content");

    const valuesOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/observability/telemetry/values"];
    expect(valuesOp?.dataExposure).toBe("content");

    const workerSlice = CF_SLICES["worker-script"];
    const createWorkerError = classifyCloudflareUpstreamError({
      status: 400,
      method: "POST",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/workers",
      body: { success: false, errors: [{ code: 10021, message: "Invalid worker name" }] },
      slice: workerSlice,
      boundValues: { account_id: "0123456789abcdef0123456789abcdef" },
    });
    expect(createWorkerError.matchedCode).toBe(10021);
    expect(createWorkerError.summary).not.toMatch(/uploaded Worker script/i);
    expect(createWorkerError.steps.join(" ")).not.toMatch(/re-upload/i);
  });

  it("enforces Pass-20 evaluator, compiler, delivery, and remediation invariants (1396-P20-1..6)", () => {
    const multipartUploadOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!;
    const jsonCreateVersionOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"]!;

    // 1396-P20-1: removedInheritedBindingCount > 0 must escalate even when keepBindings: true.
    const removedDespiteKeepTrue = evaluateCompiledOperationPolicy(
      multipartUploadOp,
      {
        keepBindings: true,
        keep_assets: true,
        liveRuntimeKnown: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
        removedInheritedBindingCount: 1,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(removedDespiteKeepTrue.autoApprovable).toBe(false);
    expect(removedDespiteKeepTrue.policyHints.effect).toBe("modify");
    expect(removedDespiteKeepTrue.policyHints.permissionChange).toBe(true);
    expect(removedDespiteKeepTrue.escalationReason).toContain("drops 1 inherited Worker binding(s)");

    // 1396-P20-2: JSON version create does not support keep_assets and must escalate unless verified no live assets.
    const jsonWithLiveAssets = evaluateCompiledOperationPolicy(
      jsonCreateVersionOp,
      {
        keepBindings: true,
        keep_assets: true,
        liveAssetsKnown: true,
        hasLiveAssets: true,
        liveRuntimeKnown: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(jsonWithLiveAssets.autoApprovable).toBe(false);
    expect(jsonWithLiveAssets.escalationReason).toContain("JSON version create does not support keep_assets");

    const jsonUnknownAssets = evaluateCompiledOperationPolicy(
      jsonCreateVersionOp,
      {
        keepBindings: true,
        keep_assets: true,
        liveRuntimeKnown: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(jsonUnknownAssets.autoApprovable).toBe(false);
    expect(jsonUnknownAssets.escalationReason).toContain("cannot verify whether Worker has static assets");

    // 1396-P20-3: bindings_inherit: "strict" is a valid control on multipart upload, non-"strict" escalates, and JSON create rejects it.
    const multipartStrictInherit = evaluateCompiledOperationPolicy(
      multipartUploadOp,
      {
        keepBindings: true,
        keep_assets: true,
        bindings_inherit: "strict",
        liveBindingsKnown: true,
        removedInheritedBindingCount: 0,
        liveRuntimeKnown: true,
        runtimeChangedKeys: [],
        clearedRuntimeKeys: [],
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(multipartStrictInherit.autoApprovable).toBe(true);

    const multipartBadInherit = evaluateCompiledOperationPolicy(
      multipartUploadOp,
      {
        keepBindings: true,
        keep_assets: true,
        bindings_inherit: "relaxed",
        liveRuntimeKnown: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(multipartBadInherit.autoApprovable).toBe(false);
    expect(multipartBadInherit.escalationReason).toContain('non-"strict" bindings_inherit');

    const jsonStrictInherit = evaluateCompiledOperationPolicy(
      jsonCreateVersionOp,
      {
        keepBindings: true,
        bindings_inherit: "strict",
        liveAssetsKnown: true,
        hasLiveAssets: false,
        liveRuntimeKnown: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(jsonStrictInherit.autoApprovable).toBe(false);
    expect(jsonStrictInherit.escalationReason).toContain("bindings_inherit on JSON version create");

    // 1396-P20-4: Forge compiler rejects new required outer multipart sibling parts before projecting into metadata.
    const openApiExtraOuterRequired: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Outer Required Multipart Part Test", version: "1.0.0" },
      paths: {
        [DEFAULT_ITEM_SETTINGS_PATH]: {
          get: {
            operationId: "getItemSettings",
            responses: jsonOkResponse({
              type: "object",
              properties: { managed: { type: "string" } },
            }),
          },
        },
        [DEFAULT_ITEM_UPLOAD_PATH]: {
          post: {
            operationId: "uploadItem",
            requestBody: multipartRequestBody({
              type: "object",
              required: ["metadata", "upload_mode"],
              properties: {
                upload_mode: { type: "string" },
                metadata: { type: "object", properties: { managed: { type: "string" } } },
              },
            }),
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const multipartOverlay = makeSettingsReadWriteOverlay({
      overlay: "outer-required-multipart-part",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
      managedFields: ["managed"],
      fullReplace: { writePropertyPath: "metadata" },
      readOpOverrides: { methodName: "getSettings" },
      writeOpOverrides: {
        methodName: "upload",
        semantics: { access: "write", dataExposure: "content", requestCodec: "multipart" },
        blobTransport: makeMultipartBlobTransport(),
        actionKind: { tag: "items.upload", label: "Upload" },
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
      },
    });
    expect(() =>
      compileWithForge(openApiExtraOuterRequired, multipartOverlay, TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/requires additional outer field\(s\) \[upload_mode\] alongside "metadata"/);

    // 1396-P20-5: secret deletion delivery is consistent between resolveActionPolicy and evaluateOperationPolicy.
    const deleteSecretOp =
      CF_OPERATIONS["DELETE /accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}"]!;
    const resolvedAction = resolveActionPolicy("worker.secret.delete");
    const evaluatedOp = evaluateCompiledOperationPolicy(deleteSecretOp, {});
    expect(resolvedAction.delivery).toBe("continue-with-simulation");
    expect(evaluatedOp.delivery).toBe(resolvedAction.delivery);
    expect(resolvedAction.autoApprovable).toBe(false);
    expect(evaluatedOp.autoApprovable).toBe(false);

    // 1396-P20-6: both 10214 and 10215 map to deployment-state remediation mentioning uploadVersion alternative.
    const workerSlice = CF_SLICES["worker-script"];
    for (const code of [10214, 10215]) {
      const classified = classifyCloudflareUpstreamError({
        status: 400,
        method: "PUT",
        path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/app/secrets",
        body: { success: false, errors: [{ code, message: "Cannot modify secrets during split" }] },
        slice: workerSlice,
        boundValues: { account_id: "0123456789abcdef0123456789abcdef" },
      });
      expect(classified.matchedCode).toBe(code);
      expect(classified.kind).toBe("invalid_request");
      expect(classified.summary).toContain(`code ${code}`);
      expect(classified.steps.join(" ")).toContain("uploadVersion");
    }
  });

  it("enforces Pass-21 stale-diff, version-asset fetch, branch-managed-field, and telemetry-query invariants (1396-P21-1..4)", () => {
    // 1396-P21-1: secret mutations include listVersions in stateMapping.fetch so stale-diff checks detect silent secret rotations.
    for (const opKey of [
      "PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets",
      "DELETE /accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
    ] as const) {
      const op = CF_OPERATIONS[opKey]!;
      expect(op.stateMapping?.staleDiffGuard).toBe(true);
      expect(op.stateMapping?.fetch).toContain(
        "GET /accounts/{account_id}/workers/scripts/{script_name}/versions",
      );
    }

    // 1396-P21-2: JSON createWorkerVersion includes version list + detail reads so live asset bindings can be verified.
    const createWorkerVersionOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"]!;
    expect(createWorkerVersionOp.stateMapping?.fetch).toContain(
      "GET /accounts/{account_id}/workers/workers/{worker_id}/versions",
    );
    expect(createWorkerVersionOp.stateMapping?.fetch).toContain(
      "GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}",
    );

    // 1396-P21-3: managedFields and autoCarryFields must be accepted together by the same destination branch.
    const splitBranchOpenApi = makeSettingsReadWriteSpec({
      openapi: "3.1.0",
      title: "Split Branch Test",
      writeMethod: "post",
      writeOperationId: "uploadItem",
      readResultSchema: {
        type: "object",
        properties: {
          bindings: { type: "array", items: { type: "string" } },
          cache_options: { type: "object", additionalProperties: true },
        },
      },
      writeSchema: {
        anyOf: [
          {
            type: "object",
            additionalProperties: false,
            properties: { bindings: { type: "array", items: { type: "string" } } },
          },
          {
            type: "object",
            additionalProperties: false,
            properties: { cache_options: { type: "object", additionalProperties: true } },
          },
        ],
      },
    });
    const splitBranchOverlay = makeSettingsReadWriteOverlay({
      overlay: "split-branch-managed-field-test",
      writeMethod: "POST",
      managedFields: ["bindings"],
      writeOpOverrides: { methodName: "uploadItem" },
    });
    expect(() =>
      compileWithForge(splitBranchOpenApi, splitBranchOverlay, TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/managed fields \[bindings\]/);

    // 1396-P21-4: non-dry telemetry query approval copy describes both running the query and persisting results.
    const telemetryQueryOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/observability/telemetry/query"]!;
    expect(CF_ACTIONS["observability.telemetry_query.save"]?.label).toBe(
      "Run & Save Telemetry Query",
    );
    const nonDryEval = evaluateCompiledOperationPolicy(telemetryQueryOp, { dry: false });
    expect(nonDryEval.autoApprovable).toBe(false);
    expect(nonDryEval.delivery).toBe("await-decision");
    expect(nonDryEval.escalationReason).toContain("runs the query");
    expect(nonDryEval.escalationReason).toContain("telemetry results");
  });

  it("enforces Pass-22 policy invariants (1396-P22-1..4)", () => {
    // 1396-P22-1: telemetry query declares requiredFilterCombination: "and", and compiler rejects
    // confined operations whose OpenAPI request schema accepts disjunctive filterCombination ("or")
    // without declaring requiredFilterCombination: "and".
    const queryOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/observability/telemetry/query"]!;
    expect(queryOp.confinement?.requiredFilterCombination).toBe("and");

    const disjunctiveFilterOpenApi: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Disjunctive Filter Confinement Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/telemetry/query": {
          post: {
            operationId: "telemetry_query",
            parameters: ACCOUNT_PATH_PARAMS,
            requestBody: jsonRequestBody({
              type: "object",
              properties: {
                parameters: {
                  type: "object",
                  properties: {
                    filterCombination: { type: "string", enum: ["and", "or", "AND", "OR"] },
                  },
                },
              },
            }),
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };
    const baseDisjunctiveOverlay: GatekeeperOverlayDocument = {
      overlay: "disjunctive-filter-test",
      slices: {
        obs: makeTestSlice("obs", {
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        }),
      },
      operations: {
        "POST /accounts/{account_id}/telemetry/query": makeTestReadOp({
          family: "Obs",
          slice: "obs",
          methodName: "queryTelemetry",
          confinement: {
            scopeField: "$metadata.service",
            boundParam: "worker_name",
            tokenScopeCoarserThanBoundResource: true,
            filterUnreliable: false,
            postFilter: {
              rowField: "$metadata.service",
              dropPoisonedCount: true,
              logEvent: "obs.scope_filter.ignored",
            },
            redactFilterErrors: true,
          },
        }),
      },
    };
    const strictDisjunctiveOverlay: GatekeeperOverlayDocument = {
      ...baseDisjunctiveOverlay,
      operations: {
        "POST /accounts/{account_id}/telemetry/query": {
          ...baseDisjunctiveOverlay.operations["POST /accounts/{account_id}/telemetry/query"]!,
          confinement: {
            ...baseDisjunctiveOverlay.operations["POST /accounts/{account_id}/telemetry/query"]!
              .confinement!,
            requiredFilterCombination: "and",
          },
        },
      },
    };
    expect(() =>
      compileWithForge(disjunctiveFilterOpenApi, baseDisjunctiveOverlay, TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/requiredFilterCombination: "and"/);
    const compiledConfinement = compileWithForge(
      disjunctiveFilterOpenApi,
      strictDisjunctiveOverlay,
      TEST_FORGE_COMPILE_OPTIONS,
    );
    expect(
      compiledConfinement.operations["POST /accounts/{account_id}/telemetry/query"]?.confinement
        ?.requiredFilterCombination,
    ).toBe("and");

    // 1396-P22-2: multipart upload with keepBindings: true must explicitly pass
    // bindings_inherit: "strict" to stay auto-approvable; omitting it escalates.
    const multipartUploadOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!;
    const missingInherit = evaluateCompiledOperationPolicy(
      multipartUploadOp,
      {
        keepBindings: true,
        keep_assets: true,
        liveRuntimeKnown: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(missingInherit.autoApprovable).toBe(false);
    expect(missingInherit.actionKind?.tag).toBe("worker.version.upload_config");
    expect(missingInherit.policyHints.effect).toBe("modify");
    expect(missingInherit.policyHints.permissionChange).toBe(true);
    expect(missingInherit.escalationReason).toContain('omits bindings_inherit: "strict"');

    const strictInherit = evaluateCompiledOperationPolicy(
      multipartUploadOp,
      {
        keepBindings: true,
        bindings_inherit: "strict",
        keep_assets: true,
        liveBindingsKnown: true,
        removedInheritedBindingCount: 0,
        liveRuntimeKnown: true,
        runtimeChangedKeys: [],
        clearedRuntimeKeys: [],
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(strictInherit.autoApprovable).toBe(true);

    // 1396-P22-3: getWorker and listWorkerVersions declare responseProjection omitting
    // untyped binding value maps (previews_base_config.env / result[].env) and expose them
    // in sensitiveFields; applyResponseProjection strips them immutably.
    const getWorkerOp = CF_OPERATIONS["GET /accounts/{account_id}/workers/workers/{worker_id}"]!;
    expect(getWorkerOp.responseProjection).toEqual({
      omitFields: ["result.previews_base_config.env"],
    });
    expect(getWorkerOp.sensitiveFields).toContain("result.previews_base_config.env");
    const projectedWorker = applyResponseProjection(
      {
        result: {
          id: "w-1",
          name: "my-worker",
          previews_base_config: {
            env: { API_TOKEN: { type: "plain_text", text: "super-secret" } },
            logpush: false,
          },
        },
      },
      getWorkerOp.responseProjection,
    );
    expect(projectedWorker).toEqual({
      result: {
        id: "w-1",
        name: "my-worker",
        previews_base_config: {
          logpush: false,
        },
      },
    });

    const listVersionsOp =
      CF_OPERATIONS["GET /accounts/{account_id}/workers/workers/{worker_id}/versions"]!;
    expect(listVersionsOp.responseProjection).toEqual({
      omitFields: ["result[].assets.jwt", "result[].bindings", "result[].env"],
    });
    expect(listVersionsOp.sensitiveFields).toContain("result[].env");
    expect(listVersionsOp.sensitiveFields).toContain("result[].bindings");
    expect(listVersionsOp.sensitiveFields).toContain("result[].assets.jwt");
    const projectedVersions = applyResponseProjection(
      {
        result: [
          {
            id: "v-1",
            assets: { jwt: "upload-token-secret", config: { html_handling: "auto-trailing-slash" } },
            bindings: [{ name: "CFG", type: "plain_text", text: "secret-var-value" }],
            env: { SECRET: { type: "plain_text", text: "leak" } },
            number: 1,
          },
          { id: "v-2", number: 2 },
        ],
      },
      listVersionsOp.responseProjection,
    );
    expect(projectedVersions).toEqual({
      result: [
        {
          id: "v-1",
          assets: { config: { html_handling: "auto-trailing-slash" } },
          number: 1,
        },
        { id: "v-2", number: 2 },
      ],
    });

    // 1396-P23-1 & 1396-P25-2: getWorkerVersion strips result.assets.jwt, result.bindings, and result.env.
    const getWorkerVersionOp =
      CF_OPERATIONS["GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}"]!;
    expect(getWorkerVersionOp.responseProjection).toEqual({
      omitFields: ["result.assets.jwt", "result.bindings", "result.env"],
    });
    expect(getWorkerVersionOp.sensitiveFields).toContain("result.assets.jwt");
    expect(getWorkerVersionOp.sensitiveFields).toContain("result.bindings");
    expect(getWorkerVersionOp.sensitiveFields).toContain("result.env");
    expect(
      applyResponseProjection(
        {
          result: {
            id: "v-1",
            assets: { jwt: "upload-token-secret", config: { not_found_handling: "none" } },
            env: { API_KEY: { type: "plain_text", text: "secret" } },
            main_module: "index.js",
          },
        },
        getWorkerVersionOp.responseProjection,
      ),
    ).toEqual({
      result: {
        id: "v-1",
        assets: { config: { not_found_handling: "none" } },
        main_module: "index.js",
      },
    });

    // 1396-P23-2: multipart uploadVersion stale-diff guard includes versions list so latest
    // inheritance source version changes cannot bypass stale-diff checks.
    const uploadVersionOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!;
    expect(uploadVersionOp.stateMapping?.staleDiffGuard).toBe(true);
    expect(uploadVersionOp.stateMapping?.fetch).toContain(
      "GET /accounts/{account_id}/workers/scripts/{script_name}/versions",
    );

    // Compiler rejects responseProjection paths missing from the OpenAPI 200 response schema.
    const badProjectionSpec: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Bad Projection Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/workers/{worker_id}": {
          get: {
            operationId: "get_worker",
            parameters: [
              ...ACCOUNT_PATH_PARAMS,
              { name: "worker_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: jsonResultResponse({
              type: "object",
              properties: { id: { type: "string" } },
            }),
          },
        },
      },
    };
    const badProjectionOverlay: GatekeeperOverlayDocument = {
      overlay: "bad-projection-test",
      slices: {
        test: makeTestSlice("test", {
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        }),
      },
      operations: {
        "GET /accounts/{account_id}/workers/{worker_id}": makeTestReadOp({
          family: "Test",
          slice: "test",
          methodName: "getWorker",
          responseProjection: { omitFields: ["result.nonexistent_field"] },
        }),
      },
    };
    expect(() =>
      compileWithForge(badProjectionSpec, badProjectionOverlay, TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/not found in OpenAPI 200 application\/json response schema/);

    // 1396-P22-4: uniqueItems alone does not imply unordered set semantics (isSetArray);
    // only explicit collectionType: "set" emits isSetArray: true.
    const orderedArrayProps = {
      priority: { type: "array", uniqueItems: true, items: { type: "string" } },
      tags: { type: "array", "x-stainless-collection-type": "set", items: { type: "string" } },
    };
    const uniqueOrderedSpec = makeSettingsReadWriteSpec({
      title: "Ordered Unique List Test",
      writeMethod: "patch",
      readResultSchema: { type: "object", properties: orderedArrayProps },
      writeSchema: { type: "object", properties: orderedArrayProps },
    });
    const uniqueOrderedOverlay = makeSettingsReadWriteOverlay({
      overlay: "unique-ordered-test",
      writeMethod: "PATCH",
    });
    const compiledUniqueOrdered = compileWithForge(
      uniqueOrderedSpec,
      uniqueOrderedOverlay,
      TEST_FORGE_COMPILE_OPTIONS,
    );
    const fieldRules =
      compiledUniqueOrdered.operations[`PATCH ${DEFAULT_ITEM_SETTINGS_PATH}`]?.stateMapping
        ?.fullReplaceProjection?.fieldRules;
    expect(fieldRules?.priority?.isSetArray).toBeUndefined();
    expect(fieldRules?.tags?.isSetArray).toBe(true);

    // 1396-P23-3: multipart wrapper object constraints (e.g. maxProperties: 1) are rejected
    // before projecting into writePropertyPath ("metadata").
    const constrainedWrapperSpec: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Constrained Multipart Wrapper Test", version: "1.0.0" },
      paths: {
        [DEFAULT_ITEM_SETTINGS_PATH]: {
          get: {
            operationId: "get_item",
            responses: jsonResultResponse({
              type: "object",
              properties: { main_module: { type: "string" } },
            }),
          },
        },
        [DEFAULT_ITEM_UPLOAD_PATH]: {
          post: {
            operationId: "upload_item",
            requestBody: multipartRequestBody({
              type: "object",
              maxProperties: 1,
              properties: {
                metadata: { type: "object", properties: { main_module: { type: "string" } } },
                files: { type: "array", items: { type: "string", format: "binary" } },
              },
            }),
            responses: { "200": { description: "OK" } },
          },
        },
      },
    };
    const constrainedWrapperOverlay = makeSettingsReadWriteOverlay({
      overlay: "constrained-wrapper-test",
      writePath: DEFAULT_ITEM_UPLOAD_PATH,
      writeMethod: "POST",
      managedFields: ["main_module"],
      fullReplace: { writePropertyPath: "metadata" },
      writeOpOverrides: {
        methodName: "uploadItem",
        semantics: { access: "write", dataExposure: "content", requestCodec: "multipart" },
        blobTransport: makeMultipartBlobTransport({ maxBytes: 1024 }),
        delivery: "continue-with-simulation",
      },
    });
    expect(() =>
      compileWithForge(
        constrainedWrapperSpec,
        constrainedWrapperOverlay,
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/outer object constraint\(s\) \[maxProperties=1\]/);
  });

  it("enforces Pass-24 JSON bindings preservation and OpenAPI 3.0 $ref sibling semantics (1396-P24-1..3)", () => {
    // 1396-P24-1: JSON version create has no keepBindings wire option; must escalate unless
    // liveBindingsKnown === true && hasLiveBindings === false.
    const jsonCreateOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"]!;
    const unknownBindings = evaluateCompiledOperationPolicy(
      jsonCreateOp,
      {
        keepBindings: true,
        liveAssetsKnown: true,
        hasLiveAssets: false,
        liveRuntimeKnown: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(unknownBindings.autoApprovable).toBe(false);
    expect(unknownBindings.policyHints.permissionChange).toBe(true);
    expect(unknownBindings.escalationReason).toContain("liveBindingsKnown is not true");

    const existingBindings = evaluateCompiledOperationPolicy(
      jsonCreateOp,
      {
        keepBindings: true,
        liveBindingsKnown: true,
        hasLiveBindings: true,
        liveAssetsKnown: true,
        hasLiveAssets: false,
        liveRuntimeKnown: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(existingBindings.autoApprovable).toBe(false);
    expect(existingBindings.policyHints.permissionChange).toBe(true);
    expect(existingBindings.escalationReason).toContain("does not support keep_bindings");

    const noExistingBindings = evaluateCompiledOperationPolicy(
      jsonCreateOp,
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
    expect(noExistingBindings.autoApprovable).toBe(true);

    // 1396-P24-3: OpenAPI 3.0.x ignores $ref sibling keywords during carry-forward analysis,
    // while OpenAPI 3.1.0 applies them.
    const makeRefSiblingSpec = (openapi: string): RawOpenApiDocument =>
      makeSettingsReadWriteSpec({
        openapi,
        title: "Ref Sibling Test",
        components: { schemas: { UnconstrainedString: { type: "string" } } },
        readResultSchema: {
          type: "object",
          properties: {
            label: { $ref: "#/components/schemas/UnconstrainedString", minLength: 5 },
          },
        },
        writeSchema: {
          type: "object",
          properties: { label: { type: "string", minLength: 5 } },
        },
      });
    const refSiblingOverlay = makeSettingsReadWriteOverlay({ overlay: "ref-sibling-test" });
    expect(() =>
      compileWithForge(makeRefSiblingSpec("3.0.3"), refSiblingOverlay, TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/has incompatible read\/write OpenAPI schemas/);

    const compiled31 = compileWithForge(
      makeRefSiblingSpec("3.1.0"),
      refSiblingOverlay,
      TEST_FORGE_COMPILE_OPTIONS,
    );
    const fullReplace31 =
      compiled31.operations["PUT /accounts/{account_id}/items/{id}/settings"]?.stateMapping
        ?.fullReplaceProjection;
    expect(fullReplace31?.autoCarryFields).toContain("label");
  });

  it("enforces Pass-25 runtime diff verification, getWorkerVersion binding omission, OpenAPI nullable union, and own-property evaluator lookup (1396-P25-1..4)", () => {
    // 1396-P25-1: liveRuntimeKnown: true must still fail closed when runtimeChangedKeys or clearedRuntimeKeys is omitted or malformed.
    const uploadOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!;
    const missingDiffArrays = evaluateCompiledOperationPolicy(
      uploadOp,
      {
        keepBindings: true,
        bindings_inherit: "strict",
        keep_assets: true,
        liveRuntimeKnown: true,
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(missingDiffArrays.autoApprovable).toBe(false);
    expect(missingDiffArrays.escalationReason).toContain(
      "runtimeChangedKeys and clearedRuntimeKeys must be string arrays",
    );

    const malformedDiffArrays = evaluateCompiledOperationPolicy(
      uploadOp,
      {
        keepBindings: true,
        bindings_inherit: "strict",
        keep_assets: true,
        liveRuntimeKnown: true,
        runtimeChangedKeys: ["limits", 42],
        clearedRuntimeKeys: [],
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(malformedDiffArrays.autoApprovable).toBe(false);
    expect(malformedDiffArrays.escalationReason).toContain(
      "runtimeChangedKeys and clearedRuntimeKeys must be string arrays",
    );

    // 1396-P25-2: getWorkerVersion omits result.bindings alongside result.assets.jwt and result.env.
    const getVersionOp =
      CF_OPERATIONS["GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}"]!;
    expect(getVersionOp.responseProjection?.omitFields).toEqual([
      "result.assets.jwt",
      "result.bindings",
      "result.env",
    ]);
    expect(getVersionOp.sensitiveFields).toContain("result.bindings");

    // 1396-P25-3: OpenAPI 3.0.3 nullable: true applies to the schema's own type before combining with allOf.
    const makeNullableAllOfSpec = (
      readLabelSchema: Record<string, unknown>,
      writeLabelSchema: Record<string, unknown>,
    ): RawOpenApiDocument =>
      makeSettingsReadWriteSpec({
        title: "Nullable AllOf Test",
        readResultSchema: { type: "object", properties: { label: readLabelSchema } },
        writeSchema: { type: "object", properties: { label: writeLabelSchema } },
      });
    const nullableAllOfOverlay = makeSettingsReadWriteOverlay({ overlay: "nullable-allof-test" });
    // Read accepts null, while write's allOf forbids null even though the outer schema has nullable: true.
    expect(() =>
      compileWithForge(
        makeNullableAllOfSpec(
          { type: "string", nullable: true },
          { type: "string", nullable: true, allOf: [{ type: "string" }] },
        ),
        nullableAllOfOverlay,
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/has incompatible read\/write OpenAPI schemas/);

    // Read's allOf forbids null even with nullable: true on the outer schema, so non-null write matches.
    const compatibleNullableAllOf = compileWithForge(
      makeNullableAllOfSpec(
        { type: "string", nullable: true, allOf: [{ type: "string" }] },
        { type: "string" },
      ),
      nullableAllOfOverlay,
      TEST_FORGE_COMPILE_OPTIONS,
    );
    expect(
      compatibleNullableAllOf.operations["PUT /accounts/{account_id}/items/{id}/settings"]
        ?.stateMapping?.fullReplaceProjection?.autoCarryFields,
    ).toContain("label");

    // 1396-P25-4: Prototype properties like "toString" must not be resolved as dynamic evaluators.
    const forgedEvaluatorOp = {
      ...uploadOp,
      quirks: { ...uploadOp.quirks, dynamicEvaluator: "toString" },
    };
    const protoResult = evaluateOperationPolicy(CF_ACTIONS, forgedEvaluatorOp, {}, {});
    expect(protoResult.autoApprovable).toBe(false);
    expect(protoResult.delivery).toBe("await-decision");
    expect(protoResult.escalationReason).toContain(
      'Required dynamic evaluator "toString" is missing from evaluator registry',
    );
  });

  it("enforces Pass-26 credential-failure precedence, readOnly oneOf request normalization, and own-property catalog lookups (1396-P26-1..3)", () => {
    // 1396-P26-1: A mixed HTTP 403 error envelope containing both a slice permission code (10023)
    // and an auth failure code (9106) must classify as authentication_failed + observerIndeterminate: true
    // instead of a definitive, cacheable permission denial.
    const mixed403 = classifyCloudflareUpstreamError({
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/demo",
      status: 403,
      body: {
        success: false,
        errors: [
          { code: 10023, message: "Permission denied" },
          { code: 9106, message: "Missing X-Auth-Key, X-Auth-Email or Authorization headers" },
        ],
      },
    });
    expect(mixed403.kind).toBe("authentication_failed");
    expect(mixed403.matchedCode).toBe(9106);
    expect(mixed403.observerIndeterminate).toBe(true);

    // 1396-P26-2: A oneOf branch whose only distinguishing required property is readOnly: true
    // must NOT be treated as provably disjoint for request-side matching.
    const readOnlyOneOfSpec = makeSettingsReadWriteSpec({
      readResultSchema: {
        type: "object",
        required: ["label"],
        properties: { label: { type: "string" } },
      },
      writeSchema: {
        oneOf: [
          { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
          {
            type: "object",
            properties: {
              label: { type: "string" },
              server_only_id: { type: "string", readOnly: true },
            },
            required: ["label", "server_only_id"],
          },
        ],
      },
    });
    const readOnlyOneOfOverlay = makeSettingsReadWriteOverlay({ overlay: "readonly-oneof-test" });
    expect(() =>
      compileWithForge(readOnlyOneOfSpec, readOnlyOneOfOverlay, TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/cannot be proven to match exactly one branch/);

    // 1396-P26-3: Catalog lookup helpers must ignore inherited Object.prototype keys like "toString".
    expect(() => getCompiledActionPolicy("toString")).toThrow(/missing from the compiled Gatekeeper catalog/);
    expect(getCompiledSlice("toString")).toBeUndefined();
    expect(getCompiledOperation("toString")).toBeUndefined();
    const protoActionOp = {
      ...CF_OPERATIONS["PUT /accounts/{account_id}/workers/scripts/{script_name}/settings"]!,
      actionTags: ["toString"],
    };
    const protoActionEval = evaluateOperationPolicy(CF_ACTIONS, protoActionOp, {}, {});
    expect(protoActionEval.autoApprovable).toBe(false);
    expect(protoActionEval.delivery).toBe("await-decision");
    expect(protoActionEval.escalationReason).toContain("has no compiled action policy");

    // 1398-P26-2 (compiler side): tokenScopeCoarserThanBoundResource=true without postFilter must fail closed.
    const missingPostFilterSpec: RawOpenApiDocument = {
      openapi: "3.0.3",
      paths: {
        "/accounts/{account_id}/telemetry/events": {
          post: {
            operationId: "query-events",
            parameters: ACCOUNT_PATH_PARAMS,
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const missingPostFilterOverlay: GatekeeperOverlayDocument = {
      overlay: "missing-postfilter-test",
      slices: { obs: makeTestSlice("obs", { boundParams: ["account_id"] }) },
      operations: {
        "POST /accounts/{account_id}/telemetry/events": makeTestReadOp({
          family: "Obs",
          slice: "obs",
          methodName: "queryEvents",
          semantics: { access: "read", dataExposure: "content" },
          confinement: {
            scopeField: "$metadata.service",
            boundParam: "worker_name",
            tokenScopeCoarserThanBoundResource: true,
            filterUnreliable: false,
            redactFilterErrors: true,
          },
        }),
      },
    };
    expect(() =>
      compileWithForge(missingPostFilterSpec, missingPostFilterOverlay, TEST_FORGE_COMPILE_OPTIONS),
    ).toThrow(/without confinement\.postFilter/);
  });

  it("enforces Pass-27 binding verification, legacy projection, asset read source, and Unicode code-point lengths (1396-P27-1..4)", () => {
    const uploadOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!;
    const jsonCreateOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"]!;

    // 1396-P27-1: multipart upload with keepBindings: true fails closed unless liveBindingsKnown and removedInheritedBindingCount are verified.
    const unverifiedBindings = evaluateCompiledOperationPolicy(
      uploadOp,
      {
        keepBindings: true,
        bindings_inherit: "strict",
        keep_assets: true,
        liveRuntimeKnown: true,
        runtimeChangedKeys: [],
        clearedRuntimeKeys: [],
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(unverifiedBindings.autoApprovable).toBe(false);
    expect(unverifiedBindings.escalationReason).toContain("liveBindingsKnown is not true");

    const missingRemovedCount = evaluateCompiledOperationPolicy(
      uploadOp,
      {
        keepBindings: true,
        bindings_inherit: "strict",
        keep_assets: true,
        liveBindingsKnown: true,
        liveRuntimeKnown: true,
        runtimeChangedKeys: [],
        clearedRuntimeKeys: [],
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(missingRemovedCount.autoApprovable).toBe(false);
    expect(missingRemovedCount.escalationReason).toContain(
      "removedInheritedBindingCount is missing",
    );

    const verifiedNoDrops = evaluateCompiledOperationPolicy(
      uploadOp,
      {
        keepBindings: true,
        bindings_inherit: "strict",
        keep_assets: true,
        liveBindingsKnown: true,
        removedInheritedBindingCount: 0,
        liveRuntimeKnown: true,
        runtimeChangedKeys: [],
        clearedRuntimeKeys: [],
        previewsEnabledKnown: true,
        previewsEnabled: false,
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(verifiedNoDrops.autoApprovable).toBe(true);

    // 1396-P27-2: multipart upload stateMapping.fetch includes modern getWorkerVersion so static assets can be verified.
    expect(uploadOp.stateMapping?.fetch).toContain(
      "GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}",
    );

    // 1396-P27-3: getSettings and getVersion project binding values out of metadata reads.
    const getSettingsOp =
      CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}/settings"]!;
    expect(getSettingsOp.responseProjection?.omitFields).toEqual([
      "result.bindings[].json",
      "result.bindings[].key_base64",
      "result.bindings[].key_jwk",
      "result.bindings[].text",
    ]);
    const projectedSettings = applyResponseProjection(
      {
        result: {
          bindings: [
            { name: "API_TOKEN", type: "plain_text", text: "sensitive-plain-text" },
            { name: "CONFIG", type: "json", json: { secret: true } },
            { name: "KEY", type: "secret_key", key_base64: "b64", key_jwk: { k: "x" } },
          ],
        },
      },
      getSettingsOp.responseProjection,
    );
    expect(projectedSettings.result.bindings).toEqual([
      { name: "API_TOKEN", type: "plain_text" },
      { name: "CONFIG", type: "json" },
      { name: "KEY", type: "secret_key" },
    ]);

    const getVersionOp =
      CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}"]!;
    expect(getVersionOp.responseProjection?.omitFields).toEqual([
      "result.resources.bindings[].json",
      "result.resources.bindings[].key_base64",
      "result.resources.bindings[].key_jwk",
      "result.resources.bindings[].text",
    ]);
    const projectedVersion = applyResponseProjection(
      {
        result: {
          id: "ver-1",
          resources: {
            bindings: [{ name: "API_TOKEN", type: "plain_text", text: "sensitive-plain-text" }],
          },
        },
      },
      getVersionOp.responseProjection,
    );
    expect(projectedVersion.result.resources.bindings).toEqual([
      { name: "API_TOKEN", type: "plain_text" },
    ]);

    // 1399-P27-3 (policy side): package_dependencies is classified in unreadableWriteFields on both upload ops.
    expect(uploadOp.stateMapping?.fullReplaceProjection?.unreadableWriteFields).toContain(
      "package_dependencies",
    );
    expect(jsonCreateOp.stateMapping?.fullReplaceProjection?.unreadableWriteFields).toContain(
      "package_dependencies",
    );
    const withPackageDeps = evaluateCompiledOperationPolicy(
      uploadOp,
      {
        keepBindings: true,
        bindings_inherit: "strict",
        keep_assets: true,
        liveBindingsKnown: true,
        removedInheritedBindingCount: 0,
        liveRuntimeKnown: true,
        runtimeChangedKeys: [],
        clearedRuntimeKeys: [],
        previewsEnabledKnown: true,
        previewsEnabled: false,
        package_dependencies: [{ name: "lodash", installedVersion: "4.17.21" }],
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(withPackageDeps.autoApprovable).toBe(false);

    // 1396-P27-4: JSON Schema minLength/maxLength checks count Unicode code points, not UTF-16 code units.
    // "\u{1F600}" is 1 Unicode code point (2 UTF-16 code units).
    const makeUnicodeSpec = (
      readProps: Record<string, unknown>,
      writeProps: Record<string, unknown>,
    ): RawOpenApiDocument =>
      makeSettingsReadWriteSpec({
        writeMethod: "post",
        readResultSchema: { type: "object", properties: readProps },
        writeSchema: { type: "object", properties: writeProps },
      });
    const unicodeOverlay = makeSettingsReadWriteOverlay({
      overlay: "unicode-codepoint-length-test",
      writeMethod: "POST",
    });
    // Read enum ["\u{1F600}"] (1 code point, 2 UTF-16 units) vs write minLength: 2 -> incompatible!
    expect(() =>
      compileWithForge(
        makeUnicodeSpec(
          { tooShortEmoji: { type: "string", enum: ["\u{1F600}"] } },
          { tooShortEmoji: { type: "string", minLength: 2 } },
        ),
        unicodeOverlay,
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/requires minLength 2/);

    // Read enum ["\u{1F600}"] (1 code point) vs write maxLength: 1 -> compatible auto-carry!
    // Read enum ["\u{1F600}"] vs write oneOf [maxLength: 1, minLength: 2] -> disjoint, compatible!
    const compiledUnicodeOk = compileWithForge(
      makeUnicodeSpec(
        {
          fitsOneCodePoint: { type: "string", enum: ["\u{1F600}"] },
          disjointOneOf: { type: "string", enum: ["\u{1F600}"] },
        },
        {
          fitsOneCodePoint: { type: "string", maxLength: 1 },
          disjointOneOf: {
            oneOf: [
              { type: "string", maxLength: 1 },
              { type: "string", minLength: 2 },
            ],
          },
        },
      ),
      unicodeOverlay,
      TEST_FORGE_COMPILE_OPTIONS,
    );
    expect(
      compiledUnicodeOk.operations[`POST ${DEFAULT_ITEM_SETTINGS_PATH}`]?.stateMapping
        ?.fullReplaceProjection?.autoCarryFields,
    ).toEqual(["disjointOneOf", "fitsOneCodePoint"]);

    // Read maxLength: 1 vs write oneOf [enum ["\u{1F600}"], maxLength: 1] -> NOT disjoint (both match "\u{1F600}"), must reject!
    expect(() =>
      compileWithForge(
        makeUnicodeSpec(
          { ambiguousOneOf: { type: "string", maxLength: 1 } },
          {
            ambiguousOneOf: {
              oneOf: [
                { type: "string", enum: ["\u{1F600}"] },
                { type: "string", maxLength: 1 },
              ],
            },
          },
        ),
        unicodeOverlay,
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/oneOf/);
  });

  it("enforces immutable worker_id observer fragments, sensitive responseProjection coverage, and provisionalId.responsePath schema validation (1396-P28-1..3)", () => {
    // 1396-P28-1: Worker Script slice uses immutable worker_id (not mutable script_name) for observer subresource fragments and dualScope.idParam.
    expect(CF_SLICES["worker-script"]?.dualScope?.idParam).toBe("worker_id");
    expect(CF_SLICES["worker-script"]?.subresourceFragments).toEqual([
      { name: "account", param: "account_id" },
      { name: "worker", param: "worker_id" },
    ]);

    // 1396-P28-2: listSecrets omits Forge-sensitive response fields via responseProjection, and compiler rejects uncovered Forge-sensitive response fields.
    const listSecretsOp =
      CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}/secrets"];
    expect(listSecretsOp?.responseProjection?.omitFields).toEqual([
      "result[].key_base64",
      "result[].key_jwk",
      "result[].text",
    ]);

    const baseSlice = makeTestSlice("items", {
      subresourceFragments: [
        { name: "account", param: "account_id" },
        { name: "item", param: "id" },
      ],
    });
    const sensitiveRespSpec: RawOpenApiDocument = {
      openapi: "3.0.3",
      paths: {
        "/accounts/{account_id}/items/{id}": {
          get: {
            operationId: "get-item-sensitive",
            parameters: ITEM_PATH_PARAMS,
            responses: jsonResultResponse({
              type: "object",
              properties: {
                id: { type: "string" },
                nested: {
                  type: "object",
                  properties: {
                    secret_value: { type: "string", "x-forge-sensitive": true },
                  },
                },
              },
            }),
          },
          post: {
            operationId: "create-item-version",
            parameters: ITEM_PATH_PARAMS,
            responses: jsonResultResponse({
              type: "object",
              properties: {
                version_id: { type: "string" },
                sequence: { type: "integer" },
                items: {
                  type: "array",
                  items: { type: "object", properties: { id: { type: "string" } } },
                },
              },
            }),
          },
        },
      },
    };
    const makeSensitiveRespOverlay = (
      overlay: string,
      omitFields?: string[],
    ): GatekeeperOverlayDocument => ({
      overlay,
      slices: { items: baseSlice },
      operations: {
        "GET /accounts/{account_id}/items/{id}": makeTestReadOp({
          methodName: "getItem",
          ...(omitFields ? { responseProjection: { omitFields } } : {}),
        }),
      },
    });

    // Uncovered Forge-sensitive response field (no responseProjection) must fail compilation.
    expect(() =>
      compileWithForge(
        sensitiveRespSpec,
        makeSensitiveRespOverlay("sensitive-resp-missing"),
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/exposes Forge-sensitive response fields \[result\.nested\.secret_value\]/);

    // Partial responseProjection that omits a sibling field instead of the sensitive field must fail.
    expect(() =>
      compileWithForge(
        sensitiveRespSpec,
        makeSensitiveRespOverlay("sensitive-resp-partial", ["result.id"]),
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/must cover Forge-sensitive response field "result\.nested\.secret_value"/);

    // Covering the sensitive field by omitting its parent ("result.nested") compiles cleanly.
    const parentOmitCompiled = compileWithForge(
      sensitiveRespSpec,
      makeSensitiveRespOverlay("sensitive-resp-parent-omit", ["result.nested"]),
      TEST_FORGE_COMPILE_OPTIONS,
    );
    expect(
      parentOmitCompiled.operations["GET /accounts/{account_id}/items/{id}"]?.responseProjection
        ?.omitFields,
    ).toEqual(["result.nested"]);

    // 1396-P28-3: provisionalId.responsePath must resolve to a scalar string in the 200 JSON response schema.
    const makeProvisionalOverlay = (responsePath: string): GatekeeperOverlayDocument => ({
      overlay: "provisional-path-test",
      slices: { items: baseSlice },
      operations: {
        "GET /accounts/{account_id}/items/{id}": makeTestReadOp({
          methodName: "getItem",
          responseProjection: { omitFields: ["result.nested.secret_value"] },
        }),
        "POST /accounts/{account_id}/items/{id}": makeTestWriteOp({
          methodName: "createItemVersion",
          actionKind: { tag: "items.create", label: "Create item version" },
          delivery: "continue-with-simulation",
          stateMapping: {
            fetch: ["GET /accounts/{account_id}/items/{id}"],
            patch: "createItemVersion",
            provisionalId: {
              prefix: "prov:item:",
              resultField: "provisionalVersionId",
              responsePath,
            },
          },
        }),
      },
    });

    // Missing path ("result.id" when schema has "result.version_id") must fail compilation.
    expect(() =>
      compileWithForge(sensitiveRespSpec, makeProvisionalOverlay("result.id"), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/provisionalId\.responsePath "result\.id" was not found/);

    // Non-string scalar path ("result.sequence" is integer) must fail compilation.
    expect(() =>
      compileWithForge(sensitiveRespSpec, makeProvisionalOverlay("result.sequence"), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/provisionalId\.responsePath "result\.sequence" must resolve to a string/);

    // Array traversal path ("result.items[].id") must fail compilation.
    expect(() =>
      compileWithForge(sensitiveRespSpec, makeProvisionalOverlay("result.items[].id"), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/must resolve to a single scalar string, not an array traversal/);

    // Valid string path ("result.version_id") compiles cleanly.
    const validProvCompiled = compileWithForge(
      sensitiveRespSpec,
      makeProvisionalOverlay("result.version_id"),
      { forgePackageVersion: "0.4.0-test" },
    );
    expect(
      validProvCompiled.operations["POST /accounts/{account_id}/items/{id}"]?.stateMapping
        ?.provisionalId?.responsePath,
    ).toBe("result.version_id");
  });
});
