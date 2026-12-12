import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ActionKind } from "@gadgets/workshop-shared/gatekeeper";
import { compileWithForge, renderCompiledCatalogModule } from "../scripts/forge-compiler.js";
import { compileConfiguratorUiModules } from "../scripts/configurator-compiler.js";
import {
  PINNED_OPENAPI_SHA256,
  PINNED_OPENAPI_URL,
  formatOpenApiSourceForError,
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
  resolveActionPolicy,
  resolveActionPolicyHints,
  satisfiesDualScopeOAuth,
} from "../src/metadata/evaluators.js";
import {
  buildSafeDashboardUrl,
  classifyCloudflareUpstreamError,
} from "../src/metadata/remediation.js";
import {
  FAIL_CLOSED_POLICY_HINTS,
  evaluateOperationPolicy,
  type GatekeeperOverlayDocument,
  type MetadataActionKind,
} from "../src/metadata/overlay-policy.js";
import { computeGrantedResourcePatterns } from "../src/resource-lifecycle.js";
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _METADATA_ACTION_KIND_MATCHES_KERNEL: AssertExact<MetadataActionKind, ActionKind> = true;
void _METADATA_ACTION_KIND_MATCHES_KERNEL;

const makePerDestOverlay = (
  verifiedSpecOmissions?: Record<string, { reason: string; schemaFromWriteOperation?: string }>,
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
    expect(FORGE_PROVENANCE.compiledActions).toBe(14);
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
      "worker.resource.delete": {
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

    // 1399.6: PUT/DELETE Worker secrets create & deploy a new Worker version, so both must be non-idempotent.
    for (const opKey of [
      "PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets",
      "DELETE /accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
    ] as const) {
      const outcome = CF_OPERATIONS[opKey].executionOutcome;
      expect(outcome?.claimBeforeApply, opKey).toBe(true);
      expect(outcome?.retry5xx, opKey).toBe(false);
      expect(outcome?.unknownOnPostDispatchTransportError, opKey).toBe(true);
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

    // Code-only upload preserving bindings with preview URLs confirmed disabled stays auto-approvable
    const codeOnly = evaluateCompiledOperationPolicy(
      uploadOp,
      { keepBindings: true, previewsEnabledKnown: true, previewsEnabled: false },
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
        managedFields: [
          "annotations",
          "bindings",
          "keep_bindings",
          "main_module",
          "package_dependencies",
        ],
        ignoredReadFields: [
          "exports_reconciliation",
          "logpush",
          "observability",
          "tags",
          "tail_consumers",
        ],
        unreadableWriteFields: ["exports", "migrations"],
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
      managedFields: ["annotations", "bindings", "main_module", "modules", "package_dependencies"],
      ignoredReadFields: [
        "exports_reconciliation",
        "logpush",
        "observability",
        "tags",
        "tail_consumers",
      ],
      unreadableWriteFields: ["assets", "containers", "env", "exports", "migrations"],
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
      filterBounds: { maxDepth: 3, maxNodes: 100 },
      fieldAliases: [{ stripPrefix: "source." }],
      filterUnreliable: false,
      postFilter: {
        rowField: "$metadata.service",
        dropPoisonedCount: true,
        logEvent: "observability.scope_filter.ignored",
      },
      modePolicies: {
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
      { keepBindings: true, previewsEnabledKnown: true, previewsEnabled: false },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    expect(uploadOnly.actionKind?.tag).toBe("worker.resource.version.create");
    expect(uploadOnly.autoApprovable).toBe(true);
    expect(uploadOnly.delivery).toBe("continue-with-simulation");

    const explicitNoDeploy = evaluateCompiledOperationPolicy(
      createVersionOp,
      { keepBindings: true, deploy: false, previewsEnabledKnown: true, previewsEnabled: false },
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
                      omitted_on_a: { type: "object", properties: { max: { type: "integer" } } },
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

    // Without verifiedSpecOmissions, upload-a does NOT auto-carry omitted_on_a while upload-b DOES.
    const strictCatalog = compileWithForge(openApi, makePerDestOverlay(), {
      forgePackageVersion: "0.4.0-test",
    });
    expect(
      strictCatalog.operations["POST /accounts/{account_id}/items/{id}/upload-a"]?.stateMapping
        ?.fullReplaceProjection?.autoCarryFields,
    ).toEqual(["shared"]);
    expect(
      strictCatalog.operations["POST /accounts/{account_id}/items/{id}/upload-a"]?.stateMapping
        ?.fullReplaceProjection?.ignoredReadFields,
    ).toEqual(["omitted_on_a"]);
    expect(
      strictCatalog.operations["POST /accounts/{account_id}/items/{id}/upload-b"]?.stateMapping
        ?.fullReplaceProjection?.autoCarryFields,
    ).toEqual(["omitted_on_a", "shared"]);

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
    ).toThrow(/already writable in destination/);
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
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/observability/telemetry/query",
      slice: CF_SLICES["worker-observability"],
      body: { success: false, errors: [] },
    });
    expect(timeoutErr.kind).toBe("upstream_transient");
    expect(timeoutErr.action).toBe("retry_later");
    expect(timeoutErr.retryable).toBe(true);
    expect(timeoutErr.observerIndeterminate).toBe(true);

    // HTTP 408 with a mapped auth/permission error code still classifies as transient + indeterminate.
    const timeoutWithCodeErr = classifyCloudflareUpstreamError({
      status: 408,
      method: "POST",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/observability/telemetry/query",
      slice: CF_SLICES["worker-observability"],
      body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
    });
    expect(timeoutWithCodeErr.kind).toBe("upstream_transient");
    expect(timeoutWithCodeErr.retryable).toBe(true);
    expect(timeoutWithCodeErr.observerIndeterminate).toBe(true);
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

    // #1399.2: Inherited runtime changes (e.g. undeployed predecessor cleared compatibility_flags or changed limits)
    // must escalate even when the caller omits those fields from the payload.
    const inheritedFlagsClear = evaluateCompiledOperationPolicy(multipartUploadOp, {
      keepBindings: true,
      liveRuntimeKnown: true,
      runtimeChangedKeys: ["compatibility_flags"],
      clearedRuntimeKeys: ["compatibility_flags"],
      effectiveRuntimeSettings: { compatibility_flags: [] },
      previewsEnabledKnown: true,
      previewsEnabled: false,
    });
    expect(inheritedFlagsClear.autoApprovable).toBe(false);
    expect(inheritedFlagsClear.actionKind?.tag).toBe("worker.version.upload_config");
    expect(inheritedFlagsClear.escalationReason).toContain("clears compatibility_flags");

    const inheritedCompatChange = evaluateCompiledOperationPolicy(multipartUploadOp, {
      keepBindings: true,
      liveRuntimeKnown: true,
      runtimeChangedKeys: ["compatibility_date", "limits"],
      clearedRuntimeKeys: [],
      effectiveRuntimeSettings: { compatibility_date: "2026-06-01", limits: { cpu_ms: 50 } },
      previewsEnabledKnown: true,
      previewsEnabled: false,
    });
    expect(inheritedCompatChange.autoApprovable).toBe(false);
    expect(inheritedCompatChange.actionKind?.tag).toBe("worker.version.upload_config");
    expect(inheritedCompatChange.escalationReason).toContain("inherits compatibility_date (2026-06-01)");
    expect(inheritedCompatChange.escalationReason).toContain("inherits limits change");

    // #1399.6: Inherited binding removals or changes with keepBindings: true and no explicit bindings escalate.
    const inheritedBindingDrop = evaluateCompiledOperationPolicy(multipartUploadOp, {
      keepBindings: true,
      liveRuntimeKnown: true,
      removedInheritedBindingCount: 1,
      previewsEnabledKnown: true,
      previewsEnabled: false,
    });
    expect(inheritedBindingDrop.autoApprovable).toBe(false);
    expect(inheritedBindingDrop.actionKind?.tag).toBe("worker.version.upload_config");
    expect(inheritedBindingDrop.escalationReason).toContain("inherits removal of 1 live Worker binding");

    const inheritedBindingChange = evaluateCompiledOperationPolicy(multipartUploadOp, {
      keepBindings: true,
      liveRuntimeKnown: true,
      changedInheritedBindingCount: 1,
      previewsEnabledKnown: true,
      previewsEnabled: false,
    });
    expect(inheritedBindingChange.autoApprovable).toBe(false);
    expect(inheritedBindingChange.actionKind?.tag).toBe("worker.version.upload_config");
    expect(inheritedBindingChange.escalationReason).toContain("inherits 1 live Worker binding change");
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
  it("keeps custom CF_OPENAPI_SPEC URLs out of provenance and error formatting (#1396.1)", () => {
    expect(resolveProvenanceOpenApiUrl(PINNED_OPENAPI_SHA256)).toBe(PINNED_OPENAPI_URL);
    expect(resolveProvenanceOpenApiUrl("0".repeat(64))).toBeUndefined();
    expect(formatOpenApiSourceForError(PINNED_OPENAPI_URL)).toBe(PINNED_OPENAPI_URL);
    expect(
      formatOpenApiSourceForError("https://internal.example.com/openapi.json?token=super-secret"),
    ).toBe("configured OpenAPI URL");
    expect(formatOpenApiSourceForError("/tmp/local-openapi.json")).toBe("/tmp/local-openapi.json");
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
  });
});
