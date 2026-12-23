import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ActionKind } from "@gadgets/workshop-shared/gatekeeper";
import {
  INSTALLED_FORGE_VERSION,
  assertPurePolicyData,
  compileWithForge,
  deriveOpenApiClientOperations,
  isOperationAllowedForGatekeeperAudience,
  prepareOpenApiForForge,
  renderCompiledCatalogModule,
  resolvePolicySlices,
  scaffoldPolicyBlanks,
  type RawOpenApiDocument,
} from "@gadgets/gatekeeper-kit/policy-compiler";
import {
  OPENAPI_SCHEMA_BIN,
  runOpenApiGeneration,
} from "../scripts/generate-openapi.js";
import {
  CLOUDFLARE_ALLOWED_FERN_AUDIENCES,
  PINNED_OPENAPI_SHA256,
  PINNED_OPENAPI_URL,
  compileMetadataFromDocument,
  computeCompilerSourcesSha256,
  hasAccountOrZoneScope,
  repairCloudflareAccountOrZoneRoutes,
  scaffoldPolicyBlanksFromDocument,
  formatOpenApiSourceForError,
  loadOpenApiRaw,
  loadPolicyConfig,
  parseOpenApiDocument,
  resolveOpenApiSource,
  sha256Hex,
  resolveProvenanceOpenApiUrl,
} from "../scripts/compile-cf-metadata.js";
import {
  CF_ACTIONS,
  CF_OPERATIONS,
  CF_SLICES,
  FORGE_PROVENANCE,
} from "../src/metadata/generated/cf-catalog.js";
import { CLOUDFLARE_DYNAMIC_EVALUATORS, cfPolicyResolver } from "../src/metadata/evaluators.js";
import {
  NON_IDEMPOTENT_WRITE_OUTCOME,
  POLICY_TODO,
  defineGatekeeperPolicy,
  escalatePolicyHints,
  evaluateOperationPolicy,
  type GatekeeperExecutionOutcomeSpec,
  type GatekeeperOverlayDocument,
  type MetadataActionKind,
  satisfiesDualScopeOAuth,
  WRITE_ONLY_SECRET_DEFAULTS,
} from "@gadgets/gatekeeper-kit/policy";
import {
  buildSafeDashboardUrl,
  classifyCloudflareUpstreamError,
  getCloudflareSliceRemediation,
  parseRateLimitResetSeconds,
  parseRetryAfterSeconds,
} from "../src/metadata/remediation.js";
import {
  buildSafeDashboardUrl as buildSafeUpstreamDashboardUrl,
  classifyUpstreamHttpError,
  extractEnvelopeErrorCodes,
  GatekeeperUpstreamError,
} from "../src/metadata/upstream-errors.js";
import { computeGrantedResourcePatterns } from "@gadgets/gatekeeper-kit/resource-lifecycle";
import {
  ACCOUNT_PATH_PARAMS,
  DEFAULT_ITEM_SETTINGS_PATH,
  DEFAULT_ITEM_UPLOAD_PATH,
  TEST_FORGE_COMPILE_OPTIONS,
  makeTestReadOp,
  makeTestSlice,
  makeTestWriteOp,
} from "./helpers/forge-test-fixtures.js";

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _METADATA_ACTION_KIND_MATCHES_KERNEL: AssertExact<MetadataActionKind, ActionKind> = true;
void _METADATA_ACTION_KIND_MATCHES_KERNEL;


function makeConfirmOverlay(): GatekeeperOverlayDocument {
  return {
    overlay: "confirm-test",
    slices: {
      items: makeTestSlice("items", {
        dualScope: { oauthScopes: ["items.write"], apiTokenGroups: ["Items Write"] },
      }),
    },
    operations: {
      [`GET ${DEFAULT_ITEM_SETTINGS_PATH}`]: makeTestReadOp({
        slice: "items",
        methodName: "getItemSettings",
      }),
      [`POST ${DEFAULT_ITEM_UPLOAD_PATH}`]: makeTestWriteOp({
        slice: "items",
        methodName: "uploadItem",
        actionKind: { tag: "items.upload", label: "Upload item" },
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
      }),
    },
  };
}

describe("forge metadata compiler & runtime safety policy", () => {
  it("records real @cloudflare/forge provenance and covers Observability + Workers Deploy slices", () => {
    expect(FORGE_PROVENANCE.forgePackage).toBe(`@cloudflare/forge@${INSTALLED_FORGE_VERSION}`);
    expect(FORGE_PROVENANCE.openApiUrl).toBe(PINNED_OPENAPI_URL);
    expect(FORGE_PROVENANCE.openApiSha256).toBe(PINNED_OPENAPI_SHA256);
    expect(FORGE_PROVENANCE.overlaySha256).toMatch(/^[a-f0-9]{64}$/);
    expect(FORGE_PROVENANCE.totalForgeMethods).toBeGreaterThan(3000);
    expect(FORGE_PROVENANCE.totalConfirmationMethods).toBeGreaterThan(0);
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
    expect(getScriptContentOp?.dataExposure).toBe("content");
    expect(getScriptContentOp?.responseCodecs).toEqual(["multipart", "text", "none"]);
    expect(CF_OPERATIONS["GET /accounts/{account_id}/workers/workers"]).toBeUndefined();

    // `workers_env` open map schema is marked sensitive via policy.config.ts `sensitiveSchemas`.
    const createVersionOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"];
    expect(createVersionOp?.sensitiveFields).toContain("env");
    expect(createVersionOp?.sensitiveFields).toContain("result.env");
    const createWorkerOp = CF_OPERATIONS["POST /accounts/{account_id}/workers/workers"];
    expect(createWorkerOp?.sensitiveFields).toContain("previews_base_config.env");
    expect(createWorkerOp?.sensitiveFields).toContain("result.previews_base_config.env");

    // Static-assets completion token in multipart Workers version uploads is patched via policy.config.ts `schemaTransforms`.
    const uploadVersionOp =
      CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"];
    expect(uploadVersionOp?.sensitiveFields).toContain("metadata.assets.jwt");

    // Cross-resource `force` delete option is stripped from single-Worker delete operations so blastRadius: "resource" holds.
    const deleteScriptOp = CF_OPERATIONS["DELETE /accounts/{account_id}/workers/scripts/{script_name}"];
    expect(deleteScriptOp?.dtsSignature).toBe("deleteScript(): Promise<unknown>");
    expect(deleteScriptOp?.dtsSignature).not.toContain("force");
    const deleteWorkerOp = CF_OPERATIONS["DELETE /accounts/{account_id}/workers/workers/{worker_id}"];
    expect(deleteWorkerOp?.dtsSignature).toBe("deleteWorker(): Promise<unknown>");
    expect(deleteWorkerOp?.dtsSignature).not.toContain("force");

    // Worker reads whose pinned OpenAPI schemas return workers_bindings or workers_env values are classified as content.
    for (const contentReadKey of [
      "GET /accounts/{account_id}/workers/scripts/{script_name}/settings",
      "GET /accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}",
      "GET /accounts/{account_id}/workers/workers/{worker_id}",
      "GET /accounts/{account_id}/workers/workers/{worker_id}/versions",
      "GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}",
    ]) {
      expect(CF_OPERATIONS[contentReadKey]?.dataExposure).toBe("content");
    }

    // Telemetry operations use x-forge-aliases upstream; canonical x-forge-availability and x-api-token-group must be preserved.
    const expectedTelemetryTokenGroups = [
      "Observability Write",
      "Observability Read",
      "Workers Metadata Read-Only",
      "Workers Observability Write",
      "Workers Observability Read",
    ];
    for (const telemetryKey of [
      "POST /accounts/{account_id}/workers/observability/telemetry/query",
      "POST /accounts/{account_id}/workers/observability/telemetry/keys",
      "POST /accounts/{account_id}/workers/observability/telemetry/values",
    ]) {
      const telemetryOp = CF_OPERATIONS[telemetryKey];
      expect(telemetryOp?.availability).toBe("generally-available");
      expect(telemetryOp?.apiTokenGroups).toEqual(expectedTelemetryTokenGroups);
    }
  });


  it("compiles every Workers Deploy ActionKind with expected approval floors and upstream confirmation clamping", () => {
    const expectedActions: Record<
      string,
      {
        autoApprovable: boolean;
        delivery: string;
        forgeConfirm: boolean;
        dynamicEvaluator?: string;
      }
    > = {
      "observability.telemetry_query.save": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: false,
        dynamicEvaluator: "observability-telemetry-query",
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
        dynamicEvaluator: "worker-version-upload",
      },
      "worker.resource.version.create_config": {
        autoApprovable: false,
        delivery: "continue-with-simulation",
        forgeConfirm: false,
        dynamicEvaluator: "worker-version-upload",
      },
      "worker.resource.version.deploy": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: false,
        dynamicEvaluator: "worker-version-upload",
      },
      "worker.version.upload": {
        autoApprovable: true,
        delivery: "continue-with-simulation",
        forgeConfirm: false,
        dynamicEvaluator: "worker-version-upload",
      },
      "worker.version.upload_config": {
        autoApprovable: false,
        delivery: "continue-with-simulation",
        forgeConfirm: false,
        dynamicEvaluator: "worker-version-upload",
      },
      "worker.deployment.deploy": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: false,
      },
      "worker.deployment.rollback": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: false,
      },
      "worker.subdomain.update": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: false,
      },
      "worker.secret.put": {
        autoApprovable: false,
        delivery: "continue-with-simulation",
        forgeConfirm: false,
      },
      "worker.secret.delete": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: true,
      },
      "worker.script.delete": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: true,
        dynamicEvaluator: "worker-script-delete",
      },
      "worker.script.force_delete": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: true,
        dynamicEvaluator: "worker-script-delete",
      },
      "worker.resource.delete": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: true,
        dynamicEvaluator: "worker-script-delete",
      },
      "worker.resource.force_delete": {
        autoApprovable: false,
        delivery: "await-decision",
        forgeConfirm: true,
        dynamicEvaluator: "worker-script-delete",
      },
    };

    expect(Object.keys(CF_ACTIONS).toSorted()).toEqual(Object.keys(expectedActions).toSorted());
    for (const [tag, expected] of Object.entries(expectedActions)) {
      const action = CF_ACTIONS[tag];
      const resolved = cfPolicyResolver.resolveActionPolicy(tag);
      expect(action).toBeDefined();
      expect(action.autoApprovable).toBe(expected.autoApprovable);
      expect(action.delivery).toBe(expected.delivery);
      expect(action.dynamicEvaluator).toBe(expected.dynamicEvaluator);
      expect(resolved.kind.tag).toBe(tag);
      if (expected.dynamicEvaluator !== undefined) {
        // Actions with a dynamicEvaluator fail closed until payload evaluation runs
        expect(resolved.autoApprovable).toBe(false);
        expect(resolved.delivery).toBe("await-decision");
      } else {
        expect(resolved.autoApprovable).toBe(expected.autoApprovable);
        expect(resolved.delivery).toBe(expected.delivery);
      }
      expect(action.forgeRequiresConfirmation).toBe(expected.forgeConfirm);
      if (expected.forgeConfirm) {
        expect(action.forgeConfirmationText).toBeTruthy();
      }
    }
  });

  it("evaluates observability telemetry query dry runs as read-only and mutating queries as manual approval", () => {
    const queryOp = cfPolicyResolver.getCompiledOperation(
      "POST /accounts/{account_id}/workers/observability/telemetry/query",
    );
    expect(queryOp?.access).toBe("dynamic");
    expect(queryOp?.quirks?.dynamicEvaluator).toBe("observability-telemetry-query");
    expect(CLOUDFLARE_DYNAMIC_EVALUATORS["observability-telemetry-query"]).toBeTypeOf("function");

    const dryRead = cfPolicyResolver.evaluateCompiledOperationPolicy(queryOp, { dry: true });
    expect(dryRead.effectiveAccess).toBe("read");
    expect(dryRead.autoApprovable).toBe(true);
    expect(dryRead.delivery).toBe("continue-with-simulation");
    expect(dryRead.policyHints.effect).toBe("none");
    expect(dryRead.policyHints.dataExposure).toBe("content");

    const omittedDry = cfPolicyResolver.evaluateCompiledOperationPolicy(queryOp, {});
    expect(omittedDry.effectiveAccess).toBe("write");
    expect(omittedDry.autoApprovable).toBe(false);
    expect(omittedDry.delivery).toBe("await-decision");
    expect(omittedDry.actionKind?.tag).toBe("observability.telemetry_query.save");
    expect(omittedDry.actionKind?.label).toBe("Run and persist telemetry results");
    expect(omittedDry.escalationReason).toContain("persists its telemetry results");
    expect(omittedDry.escalationReason).not.toContain("query definition");

    const explicitSave = cfPolicyResolver.evaluateCompiledOperationPolicy(queryOp, { dry: false });
    expect(explicitSave.effectiveAccess).toBe("write");
    expect(explicitSave.autoApprovable).toBe(false);
    expect(explicitSave.delivery).toBe("await-decision");
    expect(explicitSave.actionKind?.tag).toBe("observability.telemetry_query.save");
    expect(explicitSave.actionKind?.label).toBe("Run and persist telemetry results");
  });

  it("invokes real @cloudflare/forge parse() for x-gatekeeper delivery, x-forge-require-confirmation clamping, x-forge-sensitive extraction, and ASCII-only codegen", () => {
    const syntheticOpenApi = {
      openapi: "3.0.3",
      info: { title: "Synthetic Cloudflare API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          put: {
            operationId: "widgets_update",
            summary: "Update a widget \u2014 synthetic",
            "x-forge-require-confirmation": "This mutates a production widget",
            "x-api-token-group": ["Widgets Write"],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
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
            responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
          },
          delete: {
            operationId: "widgets_delete_hidden",
            summary: "Hidden delete endpoint",
            "x-forge-hidden": true,
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    const baseOverlay: GatekeeperOverlayDocument = {
      overlay: "test-1.0.0",
      slices: {
        widget: {
          id: "widget",
          title: "Widget",
          boundParams: ["account_id", "widget_id"],
          subresourceFragments: [
            { name: "account", param: "account_id" },
            { name: "widget", param: "widget_id" },
          ],
          dualScope: { oauthScopes: ["widgets:write"], apiTokenGroups: ["Widgets Write"] },
          observerStrategy: "per-resource-probe",
        },
      },
      operations: {
        "PUT /accounts/{account_id}/widgets/{widget_id}": {
          family: "Widgets",
          slice: "widget",
          methodName: "updateWidget",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "widget.update", label: "Update widget" },
          delivery: "continue-with-simulation",
          // Overlay optimistically asks for autoApprovable: true,
          // but upstream x-forge-require-confirmation MUST clamp it to false!
          autoApprovable: true,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          writeOnlyRedaction: { fields: ["api_secret"], ...WRITE_ONLY_SECRET_DEFAULTS },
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
    expect(op.confirmation).toBe("This mutates a production widget");
    expect(op.sensitiveFields).toContain("api_secret");

    const action = catalog.actions["widget.update"];
    expect(action).toBeDefined();
    expect(action.forgeRequiresConfirmation).toBe(true);
    expect(action.clampedByForgeConfirmation).toBe(true);
    expect(action.autoApprovable).toBe(false);
    expect(action.delivery).toBe("continue-with-simulation");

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
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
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
    const base = cfPolicyResolver.resolveActionPolicyHints("worker.script.delete");
    expect(base.effect).toBe("destructive");
    expect(base.reversibility).toBe("irreversible");

    // Attempt to downgrade via escalation overrides is clamped back to compiled values
    const attemptedDowngrade = escalatePolicyHints(base, {
      effect: "none",
      reversibility: "automatic",
      blastRadius: "item",
      costImpact: "none",
      permissionChange: false,
      dataExposure: "none",
    });
    expect(attemptedDowngrade).toEqual(base);

    const escalatedAction = cfPolicyResolver.resolveActionPolicy("worker.script.delete", {
      autoApprovable: true,
      policyHints: { effect: "none", dataExposure: "public" },
    } as unknown as Parameters<typeof cfPolicyResolver.resolveActionPolicy>[1]);
    expect(escalatedAction.autoApprovable).toBe(false);
    expect(escalatedAction.policyHints.effect).toBe("destructive");
    expect(escalatedAction.policyHints.dataExposure).toBe("public");

    // Escalating worker.version.upload with autoApprovable: false clamps autoApprovable to false
    const escalatedUpload = cfPolicyResolver.resolveActionPolicy("worker.version.upload", {
      autoApprovable: false,
      policyHints: { effect: "modify", permissionChange: true },
    });
    expect(escalatedUpload.autoApprovable).toBe(false);
    expect(escalatedUpload.policyHints.effect).toBe("modify");
    expect(escalatedUpload.policyHints.permissionChange).toBe(true);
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
    expect(missingPerm.dashboardUrl).toBe(`https://dash.cloudflare.com/${accountId}/workers-and-pages`);

    const missingAdminPerm = classifyCloudflareUpstreamError({
      status: 403,
      method: "PUT",
      path: `/accounts/${accountId}/workers/scripts/edge/secrets`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: { success: false, errors: [{ code: 10023, message: "SECRET_RAW_CANARY" }] },
    });
    expect(missingAdminPerm.kind).toBe("missing_permission");
    expect(missingAdminPerm.action).toBe("reconnect_token");
    expect(missingAdminPerm.confidence).toBe("exact-code");
    expect(missingAdminPerm.summary).not.toContain("SECRET_RAW_CANARY");
    expect(missingAdminPerm.steps[0]).toContain("Workers Admin (workers-scripts.admin)");
    expect(missingAdminPerm.requiredPermissions).toContain("Workers Admin (workers-scripts.admin)");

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
    expect(quotaExceeded.observerIndeterminate).toBe(true);
    expect(quotaExceeded.dashboardUrl).toBe(`https://dash.cloudflare.com/${accountId}/workers-and-pages`);

    const notFound = classifyCloudflareUpstreamError({
      status: 404,
      method: "GET",
      path: `/accounts/${accountId}/workers/scripts/edge/settings`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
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
      body: { success: false, errors: [{ code: 10021, message: "SECRET_SYNTAX_CANARY: Unexpected token" }] },
    });
    expect(syntaxError.kind).toBe("invalid_request");
    expect(syntaxError.confidence).toBe("exact-code");
    expect(syntaxError.action).toBe("check_input");
    expect(syntaxError.summary).toContain("10021");
    expect(syntaxError.summary).not.toContain("SECRET_SYNTAX_CANARY");

    const versionNotFound = classifyCloudflareUpstreamError({
      status: 404,
      method: "GET",
      path: `/accounts/${accountId}/workers/scripts/edge/versions/v1`,
      slice: workerSlice,
      boundValues: { account_id: accountId, script_name: "edge" },
      body: { success: false, errors: [{ code: 100146, message: "SECRET_VER_CANARY: version missing" }] },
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
      body: { success: false, errors: [{ code: 10056, message: "SECRET_MISSING_CANARY: secret not found" }] },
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
      body: { success: false, errors: [{ code: 10210, message: "SECRET_DEPLOY_CANARY: invalid version_id" }] },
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
      boundValues: { account_id: accountId },
      body: { success: false, errors: [{ code: 10040, message: "SECRET_CONFLICT_CANARY: already exists" }] },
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
      boundValues: { account_id: accountId },
      body: { success: false, errors: [{ code: 100315, message: "SECRET_PREVIEW_CANARY: >54 chars" }] },
    });
    expect(previewLengthError.kind).toBe("invalid_request");
    expect(previewLengthError.confidence).toBe("exact-code");
    expect(previewLengthError.summary).toContain("100315");
    expect(previewLengthError.summary).not.toContain("SECRET_PREVIEW_CANARY");

    const ambiguous = classifyCloudflareUpstreamError({
      status: 403,
      method: "GET",
      path: `/accounts/${accountId}/workers/scripts/edge/settings`,
      slice: workerSlice,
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
    const workerObsDual = CF_SLICES["worker-observability"]!.dualScope!;
    const workerScriptDual = CF_SLICES["worker-script"]!.dualScope!;

    expect(accountObsDual.supportsResourceScopedGrants).toBe(false);
    expect(workerObsDual.supportsResourceScopedGrants).toBe(true);
    expect(workerScriptDual.supportsResourceScopedGrants).toBe(true);

    // Account-wide observability requires workers-observability.read; per-Worker observability also requires workers-scripts.metadata_read
    expect(satisfiesDualScopeOAuth(accountObsDual, ["workers-observability.read"])).toBe(true);
    expect(satisfiesDualScopeOAuth(accountObsDual, ["workers-scripts.metadata_read"])).toBe(false);
    expect(satisfiesDualScopeOAuth(workerObsDual, ["workers-observability.read"])).toBe(false);
    expect(
      satisfiesDualScopeOAuth(workerObsDual, [
        "workers-observability.read",
        "workers-scripts.metadata_read",
      ]),
    ).toBe(true);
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

    // Worker script deploy accepts either Editor (metadata_read + edit) or Admin (+ workers-scripts.admin)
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
    expect(satisfiesDualScopeOAuth(workerScriptDual, ["workers-scripts.metadata_read"])).toBe(false);

    // Upstream wobs/vega code 10104 maps deterministically to missing_permission -> reconnect_token without leaking raw text
    const accountId = "0123456789abcdef0123456789abcdef";
    const workerObs = CF_SLICES["worker-observability"]!;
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
    expect(code10104.observerIndeterminate).toBe(false);
    expect(code10104.dashboardUrl).toBe(
      `https://dash.cloudflare.com/${accountId}/workers/services/view/edge-api/production/observability`,
    );

    // Same 10104 telemetry rule applies to account-observability and inferred telemetry routes with account dashboard links.
    const accountObs = CF_SLICES["account-observability"]!;
    const account10104 = classifyCloudflareUpstreamError({
      status: 403,
      method: "POST",
      path: `/accounts/${accountId}/workers/observability/telemetry/query`,
      slice: accountObs,
      boundValues: { account_id: accountId },
      body: {
        success: false,
        errors: [{ code: 10104, message: "SECRET_10104_CANARY: missing permission" }],
      },
    });
    expect(account10104.kind).toBe("missing_permission");
    expect(account10104.action).toBe("reconnect_token");
    expect(account10104.confidence).toBe("exact-code");
    expect(account10104.matchedCode).toBe(10104);
    expect(account10104.observerIndeterminate).toBe(false);
    expect(account10104.dashboardUrl).toBe(
      `https://dash.cloudflare.com/${accountId}/workers-and-pages/observability`,
    );

    const inferred10104 = classifyCloudflareUpstreamError({
      status: 403,
      method: "POST",
      path: `/accounts/${accountId}/workers/observability/telemetry/keys`,
      boundValues: { account_id: accountId },
      body: {
        success: false,
        errors: [{ code: 10104, message: "SECRET_10104_CANARY: missing permission" }],
      },
    });
    expect(inferred10104.kind).toBe("missing_permission");
    expect(inferred10104.action).toBe("reconnect_token");
    expect(inferred10104.confidence).toBe("exact-code");
    expect(inferred10104.matchedCode).toBe(10104);
    expect(inferred10104.observerIndeterminate).toBe(false);
    expect(inferred10104.dashboardUrl).toBe(
      `https://dash.cloudflare.com/${accountId}/workers-and-pages/observability`,
    );
  });

  it("preserves indeterminate access on HTTP 429 and 5xx even when body carries recognized error codes", () => {
    const accountId = "0123456789abcdef0123456789abcdef";
    const workerSlice = CF_SLICES["worker-script"]!;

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

    // Dynamic route (telemetry/query) fails closed to outcome-unknown verify_state unless caller declares a dry-run read
    const timeoutWithCodeErr = classifyCloudflareUpstreamError({
      status: 408,
      method: "POST",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/observability/telemetry/query",
      slice: CF_SLICES["worker-observability"],
      body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
    });
    expect(timeoutWithCodeErr.kind).toBe("unknown");
    expect(timeoutWithCodeErr.action).toBe("verify_state");
    expect(timeoutWithCodeErr.retryable).toBe(false);
    expect(timeoutWithCodeErr.observerIndeterminate).toBe(true);

    const dryRunTimeoutErr = classifyCloudflareUpstreamError({
      status: 408,
      method: "POST",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/observability/telemetry/query",
      slice: CF_SLICES["worker-observability"],
      mayHaveMutated: false,
      body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
    });
    expect(dryRunTimeoutErr.kind).toBe("upstream_transient");
    expect(dryRunTimeoutErr.action).toBe("retry_later");
    expect(dryRunTimeoutErr.retryable).toBe(true);
    expect(dryRunTimeoutErr.observerIndeterminate).toBe(true);

    // Mutating write routes on 408 / 504 classify as outcome-unknown verify_state (retryable: false)
    const workerCreate504 = classifyCloudflareUpstreamError({
      status: 504,
      method: "POST",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/workers",
      slice: CF_SLICES["worker-script"],
      body: { success: false, errors: [] },
    });
    expect(workerCreate504.kind).toBe("unknown");
    expect(workerCreate504.action).toBe("verify_state");
    expect(workerCreate504.retryable).toBe(false);
    expect(workerCreate504.observerIndeterminate).toBe(true);

    const deployTimeout = classifyCloudflareUpstreamError({
      status: 408,
      method: "POST",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge/deployments",
      slice: CF_SLICES["worker-script"],
      body: { success: false, errors: [] },
    });
    expect(deployTimeout.kind).toBe("unknown");
    expect(deployTimeout.action).toBe("verify_state");
    expect(deployTimeout.retryable).toBe(false);
    expect(deployTimeout.observerIndeterminate).toBe(true);
  });

  it("detects drift between policy.config.ts, compiler sources, and cf-catalog.ts", async () => {
    const { overlaySha256 } = await loadPolicyConfig();
    expect(FORGE_PROVENANCE.overlaySha256).toBe(overlaySha256);
    expect(FORGE_PROVENANCE.compilerSha256).toBe(computeCompilerSourcesSha256());
    for (const sliceId of Object.keys(CF_SLICES)) {
      expect(getCloudflareSliceRemediation(sliceId)).toBeDefined();
      expect(CF_SLICES[sliceId as keyof typeof CF_SLICES].remediation).toBeDefined();
    }
  });

  it("keeps custom CF_OPENAPI_SPEC URLs, statusText, and response bodies out of compiler diagnostics", async () => {
    expect(resolveProvenanceOpenApiUrl(PINNED_OPENAPI_SHA256)).toBe(PINNED_OPENAPI_URL);
    expect(resolveProvenanceOpenApiUrl("0".repeat(64))).toBeUndefined();
    expect(formatOpenApiSourceForError(PINNED_OPENAPI_URL)).toBe(PINNED_OPENAPI_URL);
    expect(formatOpenApiSourceForError(`  ${PINNED_OPENAPI_URL}\n`)).toBe(PINNED_OPENAPI_URL);
    expect(
      formatOpenApiSourceForError("https://internal.example.com/openapi.json?token=super-secret"),
    ).toBe("configured OpenAPI URL");
    expect(
      formatOpenApiSourceForError(
        "  https://internal.example.com/openapi.json?token=super-secret\n",
      ),
    ).toBe("configured OpenAPI URL");
    expect(
      formatOpenApiSourceForError("s3://bucket/openapi.json?X-Amz-Signature=super-secret"),
    ).toBe("configured OpenAPI URL");
    expect(
      formatOpenApiSourceForError("internal.example.com/openapi.json?token=super-secret"),
    ).toBe("configured OpenAPI source");
    expect(formatOpenApiSourceForError("/tmp/local-openapi.json")).toBe("/tmp/local-openapi.json");
    expect(
      resolveOpenApiSource({
        CF_OPENAPI_SPEC: "  https://internal.example.com/openapi.json?token=super-secret  ",
      }),
    ).toBe("https://internal.example.com/openapi.json?token=super-secret");
    expect(resolveOpenApiSource({ CF_OPENAPI_PATH: "   ", CF_OPENAPI_SPEC: "  " })).toBe(
      PINNED_OPENAPI_URL,
    );

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("<html>secret-body-token</html>", {
        status: 502,
        statusText: "Bad Gateway secret-status-token",
      })) as unknown as typeof fetch;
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
    const overlay = makeConfirmOverlay();
    const openApiWithEmptyConfirm = {
      openapi: "3.0.3",
      info: { title: "Confirm Test", version: "1.0.0" },
      paths: {
        [DEFAULT_ITEM_SETTINGS_PATH]: {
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
        [DEFAULT_ITEM_UPLOAD_PATH]: {
          post: {
            operationId: "uploadItem",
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
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const compiled = compileWithForge(openApiWithEmptyConfirm, overlay, {
      forgePackageVersion: "0.4.0",
      openApiSha256: "a".repeat(64),
      overlaySha256: "b".repeat(64),
    });
    const action = compiled.actions["items.upload"];
    expect(action?.forgeRequiresConfirmation).toBe(true);
    expect(action?.autoApprovable).toBe(false);
    expect(action?.clampedByForgeConfirmation).toBe(true);
    expect(compiled.operations[`POST ${DEFAULT_ITEM_UPLOAD_PATH}`]?.confirmation).toBe("");

    // Upstream confirmation on a read operation must fail compilation.
    const readConfirmSpec = structuredClone(openApiWithEmptyConfirm);
    (
      readConfirmSpec.paths[DEFAULT_ITEM_SETTINGS_PATH].get as Record<string, unknown>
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
      ...compiled.operations[`POST ${DEFAULT_ITEM_UPLOAD_PATH}`]!,
      access: "dynamic" as const,
      confirmation: "",
      quirks: {
        dynamicEvaluator: "dyn-read",
        readOnlyPostReason: "Fixture dynamic POST with read-only dry-run mode.",
      },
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
            responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
          },
          put: {
            operationId: "put_item",
            ...(writeScopes !== undefined ? { "x-forge-oauth-scopes": writeScopes } : {}),
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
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
            urlPattern: "https://dash.cloudflare.com/:account_id/items/:id",
            urlTemplate: "/{account_id}/items/{id}",
            urlParams: [
              { name: "account_id", pattern: "^[a-f0-9]{32}$" },
              { name: "id", pattern: "^[a-z0-9-]+$" },
            ],
            baselineOAuthScopes: ["workers-scripts.metadata_read", "workers-scripts.edit"],
            incrementalGrant: {
              id: "worker-admin",
              grantPattern: "https://dash.cloudflare.com/:account_id/admin",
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
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });

    expect(() =>
      compileWithForge(
        makeDoc(["workers-scripts.metadata_read"], ["r2.admin"]),
        makeOverlay(["workers-scripts.admin"]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/do not satisfy OpenAPI x-forge-oauth-scopes/);

    expect(() =>
      compileWithForge(
        makeDoc(["workers-scripts.metadata_read"], ["r2.admin"]),
        makeOverlay(["r2.admin"]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/outside slice "s" configured OAuth grants/);

    expect(() =>
      compileWithForge(
        makeDoc(["workers-scripts.admin"], ["workers-scripts.admin"]),
        makeOverlay(["workers-scripts.admin"]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/cannot be satisfied by slice "s" baseline OAuth scopes/);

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

    // Routing failures (7000/7003) remain indeterminate even when co-occurring with slice resource/permission codes.
    const routingWithNotFound = classifyCloudflareUpstreamError({
      status: 404,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-worker",
      body: {
        success: false,
        errors: [
          { code: 7003, message: "Could not route to endpoint" },
          { code: 10007, message: "workers.api.error.script_not_found" },
        ],
      },
      slice: CF_SLICES["worker-script"],
      boundValues: { account_id: "0123456789abcdef0123456789abcdef", script_name: "my-worker" },
    });
    expect(routingWithNotFound.matchedCode).toBe(7003);
    expect(routingWithNotFound.kind).toBe("unknown");
    expect(routingWithNotFound.observerIndeterminate).toBe(true);

    const routingWithPermDenied = classifyCloudflareUpstreamError({
      status: 403,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-worker",
      body: {
        success: false,
        errors: [
          { code: 7000, message: "No route for that URI" },
          { code: 10023, message: "Unauthorized" },
        ],
      },
      slice: CF_SLICES["worker-script"],
      boundValues: { account_id: "0123456789abcdef0123456789abcdef", script_name: "my-worker" },
    });
    expect(routingWithPermDenied.matchedCode).toBe(7000);
    expect(routingWithPermDenied.kind).toBe("unknown");
    expect(routingWithPermDenied.observerIndeterminate).toBe(true);
  });

  it("sanitizes rejected fetch errors in loadOpenApiRaw without leaking URL credentials", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      throw new TypeError(`Failed to parse URL from ${String(url)}`);
    }) as unknown as typeof fetch;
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

      // Leading/trailing whitespace around signed URLs must dispatch to fetch (not readFileSync)
      // and never leak query strings or credentials on any error path.
      let paddedUrlErr = "";
      try {
        await loadOpenApiRaw(
          "  https://user:top-secret-pass@internal.example.com/openapi.json?token=query-secret-val\n",
        );
      } catch (err) {
        paddedUrlErr = err instanceof Error ? err.message : String(err);
      }
      expect(paddedUrlErr).toBe(
        "Failed to download OpenAPI spec from configured OpenAPI URL: network or URL error",
      );
      expect(paddedUrlErr).not.toContain("top-secret-pass");
      expect(paddedUrlErr).not.toContain("query-secret-val");
      expect(paddedUrlErr).not.toContain("internal.example.com");
    } finally {
      globalThis.fetch = origFetch;
    }

    // Unsupported URL schemes and query-bearing file-read failures must also redact secrets.
    let schemeErr = "";
    try {
      await loadOpenApiRaw("  s3://bucket/openapi.json?X-Amz-Signature=s3-secret-val ");
    } catch (err) {
      schemeErr = err instanceof Error ? err.message : String(err);
    }
    expect(schemeErr).toBe(
      "Failed to load OpenAPI spec from configured OpenAPI URL: unsupported URL scheme",
    );
    expect(schemeErr).not.toContain("s3-secret-val");

    let queryPathErr = "";
    try {
      await loadOpenApiRaw("  internal.example.com/openapi.json?token=fs-secret-val ");
    } catch (err) {
      queryPathErr = err instanceof Error ? err.message : String(err);
    }
    expect(queryPathErr).toBe(
      "Failed to read OpenAPI spec from configured OpenAPI source (ENOENT)",
    );
    expect(queryPathErr).not.toContain("fs-secret-val");
    expect(queryPathErr).not.toContain("internal.example.com");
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
            responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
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

    let scaffoldRemoteErr = "";
    try {
      scaffoldPolicyBlanksFromDocument({
        openApiDoc: badDoc,
        targetOperations: ["GET /accounts/{account_id}/items"],
        overlayDoc: overlay,
        openApiSource: "https://internal.example.com/openapi.json?token=secret-token",
        openApiSha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
      });
    } catch (err) {
      scaffoldRemoteErr = err instanceof Error ? err.message : String(err);
    }
    expect(scaffoldRemoteErr).toContain("configured OpenAPI URL");
    expect(scaffoldRemoteErr).toContain("abcdef012345");
    expect(scaffoldRemoteErr).not.toContain("UNTRUSTED_BODY_VALUE_DO_NOT_LEAK_42");
    expect(scaffoldRemoteErr).not.toContain("secret-token");
    expect(scaffoldRemoteErr).not.toContain("internal.example.com");

    let scaffoldLocalErr = "";
    try {
      scaffoldPolicyBlanksFromDocument({
        openApiDoc: badDoc,
        targetOperations: ["GET /accounts/{account_id}/items"],
        overlayDoc: overlay,
        openApiSource: "/tmp/local-openapi.json",
        openApiSha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
      });
    } catch (err) {
      scaffoldLocalErr = err instanceof Error ? err.message : String(err);
    }
    expect(scaffoldLocalErr).toContain("UNTRUSTED_BODY_VALUE_DO_NOT_LEAK_42");
  });

  it("redacts upstream prose and identifiers in scaffold output for unpinned remote OpenAPI documents", () => {
    const remoteDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Remote API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "secretCanaryOperationId",
            summary: "UNTRUSTED_REMOTE_SUMMARY_CANARY_99",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      secret_canary_field: { type: "string", "x-sensitive": true },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                description: "OK",
                content: { "application/json": { schema: { type: "object" } } },
              },
            },
          },
        },
      },
    };
    const overlay = defineGatekeeperPolicy({
      overlay: "test-scaffold-redaction",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {},
    });

    const unpinnedRemoteBlanks = scaffoldPolicyBlanksFromDocument({
      openApiDoc: remoteDoc,
      targetOperations: ["POST /accounts/{account_id}/items"],
      overlayDoc: overlay,
      openApiSource: "https://untrusted.example.com/openapi.json",
      openApiSha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    });
    expect(unpinnedRemoteBlanks).toHaveLength(1);
    const unpinnedBlank = unpinnedRemoteBlanks[0]!;
    expect(unpinnedBlank.policy["methodName"]).toBe(POLICY_TODO);
    expect((unpinnedBlank.policy["actionKind"] as Record<string, unknown>)["label"]).toBe(
      POLICY_TODO,
    );
    expect(unpinnedBlank.sensitiveRequestFields).toEqual([]);
    expect((unpinnedBlank.policy["writeOnlyRedaction"] as Record<string, unknown>)["fields"]).toEqual([POLICY_TODO]);
    expect(unpinnedBlank.sensitiveResponseFields).toEqual([]);
    expect(JSON.stringify(unpinnedBlank)).not.toContain("UNTRUSTED_REMOTE_SUMMARY_CANARY_99");
    expect(JSON.stringify(unpinnedBlank)).not.toContain("secretCanaryOperationId");
    expect(JSON.stringify(unpinnedBlank)).not.toContain("secret_canary_field");

    // Local files and pinned remote specs retain scaffolded labels and identifiers
    const localBlanks = scaffoldPolicyBlanksFromDocument({
      openApiDoc: remoteDoc,
      targetOperations: ["POST /accounts/{account_id}/items"],
      overlayDoc: overlay,
      openApiSource: "/tmp/local-openapi.json",
      openApiSha256: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    });
    expect(localBlanks[0]!.policy["methodName"]).toBe("secretCanaryOperationId");
    expect((localBlanks[0]!.policy["actionKind"] as Record<string, unknown>)["label"]).toBe(
      "UNTRUSTED_REMOTE_SUMMARY_CANARY_99",
    );

    const pinnedRemoteBlanks = scaffoldPolicyBlanksFromDocument({
      openApiDoc: remoteDoc,
      targetOperations: ["POST /accounts/{account_id}/items"],
      overlayDoc: overlay,
      openApiSource: PINNED_OPENAPI_URL,
      openApiSha256: PINNED_OPENAPI_SHA256,
    });
    expect(pinnedRemoteBlanks[0]!.policy["methodName"]).toBe("secretCanaryOperationId");
    expect((pinnedRemoteBlanks[0]!.policy["actionKind"] as Record<string, unknown>)["label"]).toBe(
      "UNTRUSTED_REMOTE_SUMMARY_CANARY_99",
    );
  });

  it("classifies documented permission refusals (10023/9109) on HTTP 401 and keeps unverified 401/403/404 indeterminate", () => {
    const perm401With10023 = classifyCloudflareUpstreamError({
      status: 401,
      method: "DELETE",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/workers/11111111-2222-3333-4444-555555555555",
      body: { success: false, errors: [{ code: 10023, message: "Authentication error" }] },
      boundValues: {
        account_id: "0123456789abcdef0123456789abcdef",
      },
    });
    expect(perm401With10023.kind).toBe("missing_permission");
    expect(perm401With10023.confidence).toBe("exact-code");
    expect(perm401With10023.matchedCode).toBe(10023);
    expect(perm401With10023.action).toBe("reconnect_token");
    expect(perm401With10023.observerIndeterminate).toBe(false);
    expect(perm401With10023.codes).toEqual([10023]);

    const perm401With9109 = classifyCloudflareUpstreamError({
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
    expect(perm401With9109.kind).toBe("missing_permission");
    expect(perm401With9109.confidence).toBe("exact-code");
    expect(perm401With9109.matchedCode).toBe(9109);
    expect(perm401With9109.observerIndeterminate).toBe(false);
    expect(perm401With9109.codes).toEqual([9109]);

    // Unverified 403 responses (plain text or missing `success: false`) must stay status-fallback and observerIndeterminate.
    const plainText403 = classifyCloudflareUpstreamError({
      status: 403,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-worker",
      body: undefined,
    });
    expect(plainText403.kind).toBe("missing_permission");
    expect(plainText403.confidence).toBe("status-fallback");
    expect(plainText403.observerIndeterminate).toBe(true);

    const nonEnvelope403 = classifyCloudflareUpstreamError({
      status: 403,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/my-worker",
      body: { errors: [{ code: 10023, message: "Proxy spoofed" }] },
    });
    expect(nonEnvelope403.kind).toBe("missing_permission");
    expect(nonEnvelope403.confidence).toBe("status-fallback");
    expect(nonEnvelope403.observerIndeterminate).toBe(true);
    expect(nonEnvelope403.codes).toEqual([]);

    // Status-only 404 without a documented Cloudflare not-found code must stay status-fallback and observerIndeterminate,
    // while documented 10007 resolves to exact-code even when `slice` is omitted.
    const statusOnly404 = classifyCloudflareUpstreamError({
      status: 404,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/workers/11111111-2222-3333-4444-555555555555",
      body: { success: false, errors: [{ code: 99999, message: "Unknown" }] },
    });
    expect(statusOnly404.kind).toBe("resource_not_found");
    expect(statusOnly404.confidence).toBe("status-fallback");
    expect(statusOnly404.observerIndeterminate).toBe(true);

    const exactNotFoundNoSlice = classifyCloudflareUpstreamError({
      status: 404,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/workers/11111111-2222-3333-4444-555555555555",
      body: { success: false, errors: [{ code: 10007, message: "Worker not found" }] },
    });
    expect(exactNotFoundNoSlice.kind).toBe("resource_not_found");
    expect(exactNotFoundNoSlice.confidence).toBe("exact-code");
    expect(exactNotFoundNoSlice.matchedCode).toBe(10007);
    expect(exactNotFoundNoSlice.observerIndeterminate).toBe(false);

    // Documented Worker creation limits (10037 worker count, 100103 tag count) classify as quota_exceeded
    // on HTTP 403 even when `slice` is omitted.
    for (const limitCode of [10037, 100103]) {
      const limitErr = classifyCloudflareUpstreamError({
        status: 403,
        method: "POST",
        path: "/accounts/0123456789abcdef0123456789abcdef/workers/workers",
        body: { success: false, errors: [{ code: limitCode, message: "Limit reached" }] },
      });
      expect(limitErr.kind).toBe("quota_exceeded");
      expect(limitErr.confidence).toBe("exact-code");
      expect(limitErr.matchedCode).toBe(limitCode);
      expect(limitErr.observerIndeterminate).toBe(true);
    }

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

  it("classifies documented code-less Workers Observability telemetry 403 envelopes as definitive denial while keeping bare/non-telemetry 403 indeterminate", () => {
    const accountId = "0123456789abcdef0123456789abcdef";
    const telemetrySlice = CF_SLICES["account-observability"];
    const telemetryPaths = [
      `/accounts/${accountId}/workers/observability/telemetry/query`,
      `/accounts/${accountId}/workers/observability/telemetry/keys`,
      `/accounts/${accountId}/workers/observability/telemetry/values`,
    ];

    for (const path of telemetryPaths) {
      const denied = classifyCloudflareUpstreamError({
        status: 403,
        method: "POST",
        path,
        body: {
          success: false,
          errors: [{ message: "Forbidden", detail: "SECRET_TELEMETRY_DETAIL_CANARY" }],
          messages: [],
        },
        slice: telemetrySlice,
        boundValues: { account_id: accountId },
      });
      expect(denied.kind).toBe("missing_permission");
      expect(denied.action).toBe("reconnect_token");
      expect(denied.confidence).toBe("ambiguous");
      expect(denied.retryable).toBe(false);
      expect(denied.observerIndeterminate).toBe(false);
      expect(denied.codes).toEqual([]);
      expect(denied.requiredPermissions).toContain("Account: Workers Observability: Read");
      expect(denied.dashboardUrl).toBe(
        `https://dash.cloudflare.com/${accountId}/workers-and-pages/observability`,
      );
      expect(denied.summary).not.toContain("SECRET_TELEMETRY_DETAIL_CANARY");
      expect(denied.steps.join(" ")).not.toContain("SECRET_TELEMETRY_DETAIL_CANARY");
    }

    // Bare or non-matching 403 bodies on telemetry routes must stay status-fallback and observerIndeterminate
    const bareTelemetry403 = classifyCloudflareUpstreamError({
      status: 403,
      method: "POST",
      path: `/accounts/${accountId}/workers/observability/telemetry/keys`,
      body: "Forbidden by proxy",
      slice: telemetrySlice,
      boundValues: { account_id: accountId },
    });
    expect(bareTelemetry403.confidence).toBe("status-fallback");
    expect(bareTelemetry403.observerIndeterminate).toBe(true);

    const wrongMessageTelemetry403 = classifyCloudflareUpstreamError({
      status: 403,
      method: "POST",
      path: `/accounts/${accountId}/workers/observability/telemetry/keys`,
      body: { success: false, errors: [{ message: "Proxy denied" }], messages: [] },
      slice: telemetrySlice,
      boundValues: { account_id: accountId },
    });
    expect(wrongMessageTelemetry403.confidence).toBe("status-fallback");
    expect(wrongMessageTelemetry403.observerIndeterminate).toBe(true);

    // Same code-less envelope on a non-telemetry route must remain status-fallback and observerIndeterminate
    const nonTelemetry403 = classifyCloudflareUpstreamError({
      status: 403,
      method: "GET",
      path: `/accounts/${accountId}/workers/scripts/my-worker`,
      body: { success: false, errors: [{ message: "Forbidden" }], messages: [] },
      slice: CF_SLICES["worker-script"],
      boundValues: { account_id: accountId, script_name: "my-worker" },
    });
    expect(nonTelemetry403.confidence).toBe("status-fallback");
    expect(nonTelemetry403.observerIndeterminate).toBe(true);

    // Wrong HTTP method on a telemetry route must remain status-fallback and observerIndeterminate
    const wrongMethodTelemetry403 = classifyCloudflareUpstreamError({
      status: 403,
      method: "GET",
      path: `/accounts/${accountId}/workers/observability/telemetry/keys`,
      body: { success: false, errors: [{ message: "Forbidden" }], messages: [] },
      slice: telemetrySlice,
      boundValues: { account_id: accountId },
    });
    expect(wrongMethodTelemetry403.confidence).toBe("status-fallback");
    expect(wrongMethodTelemetry403.observerIndeterminate).toBe(true);

    // Telemetry 403 with any error_chain (e.g. nested 971 rate limit or 7003 routing failure) must stay indeterminate
    for (const errorChain of [
      [{ code: 971, message: "Rate limit" }],
      [{ code: 7003, message: "Could not route" }],
      [],
    ]) {
      const chainedTelemetry403 = classifyCloudflareUpstreamError({
        status: 403,
        method: "POST",
        path: `/accounts/${accountId}/workers/observability/telemetry/query`,
        body: {
          success: false,
          errors: [{ message: "Forbidden", error_chain: errorChain }],
          messages: [],
        },
        slice: telemetrySlice,
        boundValues: { account_id: accountId },
      });
      expect(chainedTelemetry403.confidence).toBe("status-fallback");
      expect(chainedTelemetry403.observerIndeterminate).toBe(true);
    }
  });

  describe("policy.config.ts pure-data guard, shorthand resolution, and --scaffold", () => {
    it("rejects functions, getters, symbols, non-plain objects, non-finite numbers, and POLICY_TODO sentinels", () => {
      expect(() => assertPurePolicyData({ ok: true, count: 1, items: ["a", null] })).not.toThrow();
      expect(() => assertPurePolicyData({ fn: () => 1 })).toThrow(/must be pure data/);
      const withGetter: Record<string, unknown> = {};
      Object.defineProperty(withGetter, "computed", {
        enumerable: true,
        get: () => "dynamic",
      });
      expect(() => assertPurePolicyData(withGetter)).toThrow(/accessor property/);
      expect(() => assertPurePolicyData({ created: new Date() })).toThrow(/plain objects/);
      expect(() => assertPurePolicyData({ limit: Number.NaN })).toThrow(/finite number/);
      expect(() => assertPurePolicyData({ label: POLICY_TODO })).toThrow(/unfilled POLICY_TODO/);
      expect(() => assertPurePolicyData({ label: `prefix-${POLICY_TODO}` })).toThrow(/unfilled POLICY_TODO/);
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
      const accountParam = [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }];
      const doc = {
        openapi: "3.0.3",
        info: { title: "Scaffold Test", version: "1.0.0" },
        paths: {
          "/accounts/{account_id}/items": {
            get: {
              operationId: "list_items",
              summary: "List items",
              parameters: accountParam,
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        properties: {
                          id: { type: "string" },
                          api_key: { type: "string", "x-forge-sensitive": true },
                        },
                      },
                    },
                  },
                },
              },
            },
            post: {
              operationId: "create_item",
              summary: "Create item",
              parameters: accountParam,
              requestBody: {
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        name: { type: "string" },
                        secret_token: { type: "string", "x-forge-sensitive": true },
                      },
                    },
                  },
                },
              },
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: { type: "object", properties: { id: { type: "string" } } },
                    },
                  },
                },
              },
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

      // Compiling a policy that still contains a scaffolded POLICY_TODO blank must fail closed.
      const withUnfilledBlank: GatekeeperOverlayDocument = {
        ...existing,
        operations: {
          ...existing.operations,
          [postBlank.key]: postBlank.policy as unknown as GatekeeperOverlayDocument["operations"][string],
        },
      };
      expect(() => compileWithForge(doc, withUnfilledBlank)).toThrow(
        /unfilled POLICY_TODO/,
      );
    });

    it("prepareOpenApiForForge mirrors x-sensitive, ignores invalid hidden ops, repairs account_or_zone routes, and enforces x-fern-audiences", () => {
      expect(hasAccountOrZoneScope("/{account_or_zone}/{account_or_zone_id}/access/apps")).toBe(true);
      expect(hasAccountOrZoneScope("/accounts/{account_id}/workers/scripts")).toBe(false);
      expect(
        isOperationAllowedForGatekeeperAudience({}, CLOUDFLARE_ALLOWED_FERN_AUDIENCES),
      ).toBe(true);
      expect(
        isOperationAllowedForGatekeeperAudience(
          { "x-fern-audiences": [] },
          CLOUDFLARE_ALLOWED_FERN_AUDIENCES,
        ),
      ).toBe(false);
      expect(
        isOperationAllowedForGatekeeperAudience(
          { "x-fern-audiences": "internal" },
          CLOUDFLARE_ALLOWED_FERN_AUDIENCES,
        ),
      ).toBe(false);
      expect(
        isOperationAllowedForGatekeeperAudience(
          { "x-fern-audiences": ["sdk"] },
          CLOUDFLARE_ALLOWED_FERN_AUDIENCES,
        ),
      ).toBe(true);
      expect(
        isOperationAllowedForGatekeeperAudience(
          { "x-fern-audiences": ["terraform"] },
          CLOUDFLARE_ALLOWED_FERN_AUDIENCES,
        ),
      ).toBe(false);
      expect(
        isOperationAllowedForGatekeeperAudience(
          { "x-fern-audiences": ["terraform", "sdk"] },
          CLOUDFLARE_ALLOWED_FERN_AUDIENCES,
        ),
      ).toBe(true);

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
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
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
              "x-forge-group-name": "zero_trust.access.applications",
              "x-forge-hidden": true,
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
            },
          },
          "/accounts/{account_id}/terraform-only": {
            get: {
              operationId: "tf-only",
              "x-fern-audiences": ["terraform"],
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
            },
          },
        },
      };

      const prepared = prepareOpenApiForForge(doc);
      // 1. x-sensitive mirrored onto x-forge-sensitive without mutating original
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

      // 3. prepareOpenApiForForge stays provider-agnostic (does not rewrite Cloudflare account_or_zone routes)
      const untouchedAozPath = prepared.paths?.["/{account_or_zone}/{account_or_zone_id}/access/apps"] as Record<
        string,
        unknown
      >;
      const untouchedAozGet = untouchedAozPath.get as Record<string, unknown>;
      expect(untouchedAozGet["x-forge-hidden"]).toBe(true);
      expect(untouchedAozGet.operationId).toBeUndefined();

      // Cloudflare's explicit preprocessor repairs dual-scoped account_or_zone routes without mutating input
      // while preserving upstream x-forge-hidden so hidden routes still require explicit allowHidden opt-in.
      const repaired = repairCloudflareAccountOrZoneRoutes(doc);
      const aozPath = repaired.paths?.["/{account_or_zone}/{account_or_zone_id}/access/apps"] as Record<
        string,
        unknown
      >;
      expect((aozPath.parameters as Array<{ name: string }>)[1]?.name).toBe("account_or_zone_id");
      const aozGet = aozPath.get as Record<string, unknown>;
      expect(aozGet.operationId).toBe("get:/{account_or_zone}/{account_or_zone_id}/access/apps");
      expect(aozGet["x-forge-hidden"]).toBe(true);
      // Original input doc remains untouched
      const origAozPath = doc.paths?.["/{account_or_zone}/{account_or_zone_id}/access/apps"] as
        | Record<string, unknown>
        | undefined;
      const origAozGet = origAozPath?.get as Record<string, unknown> | undefined;
      expect(origAozGet?.["x-forge-hidden"]).toBe(true);

      // Hidden repaired dual-scoped route still requires explicit quirks.allowHidden=true to admit.
      const hiddenAozBaseOp = makeTestReadOp({ slice: "items", methodName: "listAccessApps" });
      const hiddenAozSlices = {
        items: makeTestSlice("items", {
          observerStrategy: "account-probe",
          boundParams: ["account_or_zone", "account_or_zone_id"],
        }),
      };
      expect(() =>
        compileMetadataFromDocument({
          openApiDoc: doc,
          overlayDoc: {
            overlay: "1.0.0",
            slices: hiddenAozSlices,
            operations: {
              "GET /{account_or_zone}/{account_or_zone_id}/access/apps": hiddenAozBaseOp,
            },
          },
          openApiSource: "/tmp/local-openapi.json",
          openApiSha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          overlaySha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          forgePackageVersion: "0.4.0-test",
        }),
      ).toThrow(/marked x-forge-hidden=true by Forge and requires quirks\.allowHidden=true/);
      expect(() =>
        compileMetadataFromDocument({
          openApiDoc: doc,
          overlayDoc: {
            overlay: "1.0.0",
            slices: hiddenAozSlices,
            operations: {
              "GET /{account_or_zone}/{account_or_zone_id}/access/apps": {
                ...hiddenAozBaseOp,
                quirks: { allowHidden: true },
              },
            },
          },
          openApiSource: "/tmp/local-openapi.json",
          openApiSha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          overlaySha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          forgePackageVersion: "0.4.0-test",
        }),
      ).not.toThrow();

      // 4. x-sensitive mirroring causes Forge compile-time writeOnlyRedaction check to enforce redaction
      const tfOverlay: GatekeeperOverlayDocument = {
        overlay: "1.0.0",
        slices: { items: makeTestSlice("items") },
        operations: {
          "GET /accounts/{account_id}/terraform-only": makeTestReadOp({
            slice: "items",
            methodName: "getTfOnly",
          }),
        },
      };
      expect(() =>
        compileMetadataFromDocument({
          openApiDoc: doc,
          overlayDoc: tfOverlay,
          openApiSource: "/tmp/local-openapi.json",
          openApiSha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          overlaySha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          forgePackageVersion: "0.4.0-test",
        }),
      ).toThrow(/disallowed x-fern-audiences/);
      expect(() =>
        scaffoldPolicyBlanksFromDocument({
          openApiDoc: doc,
          targetOperations: ["GET /accounts/{account_id}/terraform-only"],
          overlayDoc: { ...tfOverlay, operations: {} },
          openApiSource: "/tmp/local-openapi.json",
          openApiSha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        }),
      ).toThrow(/disallowed x-fern-audiences/);
    });

    it("repairs account_or_zone parameters referenced via URI-encoded and ~1-escaped local JSON Pointers", () => {
      const refDoc: RawOpenApiDocument = {
        openapi: "3.1.0",
        info: { title: "Encoded Ref API", version: "1.0.0" },
        components: {
          parameters: {
            "Account Id": {
              name: "account_id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
            "Account/Id": {
              name: "account_id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
            ScopeParam: {
              name: "account_or_zone",
              in: "path",
              required: true,
              schema: { type: "string", enum: ["accounts", "zones"] },
            },
          },
        },
        paths: {
          "/{account_or_zone}/{account_or_zone_id}/encoded": {
            parameters: [
              { $ref: "#/components/parameters/ScopeParam" },
              { $ref: "#/components/parameters/Account%20Id" },
            ],
            get: {
              "x-forge-group-name": "Access",
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
            },
          },
          "/{account_or_zone}/{account_or_zone_id}/escaped": {
            parameters: [
              { $ref: "#/components/parameters/ScopeParam" },
              { $ref: "#/components/parameters/Account~1Id" },
            ],
            get: {
              "x-forge-group-name": "Access",
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
            },
          },
        },
      };

      const repaired = repairCloudflareAccountOrZoneRoutes(refDoc);
      const encodedParams = (
        repaired.paths?.["/{account_or_zone}/{account_or_zone_id}/encoded"] as
          | Record<string, unknown>
          | undefined
      )?.parameters as Array<{ name?: string }> | undefined;
      const escapedParams = (
        repaired.paths?.["/{account_or_zone}/{account_or_zone_id}/escaped"] as
          | Record<string, unknown>
          | undefined
      )?.parameters as Array<{ name?: string }> | undefined;
      expect(encodedParams?.[1]?.name).toBe("account_or_zone_id");
      expect(escapedParams?.[1]?.name).toBe("account_or_zone_id");
    });

    it("parses X-RateLimit-Reset fallback when Retry-After is absent or unparseable", () => {
      const nowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
      expect(parseRateLimitResetSeconds(String(Math.floor(nowMs / 1000) + 45), nowMs)).toBe(45);
      expect(parseRateLimitResetSeconds(String(Math.floor(nowMs / 1000) - 5), nowMs)).toBeUndefined();
      expect(parseRateLimitResetSeconds("not-a-timestamp", nowMs)).toBeUndefined();

      // Retry-After takes precedence when valid
      expect(parseRetryAfterSeconds("12", String(Math.floor(nowMs / 1000) + 99))).toBe(12);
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

    it("derives OpenAPI client allowlist and validates platformClientOperations with Cloudflare audiences", () => {
      const doc: RawOpenApiDocument = {
        openapi: "3.0.3",
        info: { title: "Allowlist Test", version: "1.0.0" },
        paths: {
          "/accounts": {
            get: {
              operationId: "accounts-list",
              "x-forge-group-name": "Accounts",
              "x-fern-audiences": ["sdk"],
              responses: { "200": { description: "ok" } },
            },
          },
          "/accounts/{account_id}/items": {
            get: {
              operationId: "items-list",
              "x-forge-group-name": "Items",
              "x-fern-audiences": ["sdk"],
              parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
              responses: { "200": { description: "ok" } },
            },
            post: {
              operationId: "items-create",
              "x-forge-group-name": "Items",
              "x-fern-audiences": ["sdk"],
              parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
              responses: { "200": { description: "ok" } },
            },
          },
          "/accounts/{account_id}/terraform-only": {
            get: {
              operationId: "items-terraform",
              "x-forge-group-name": "Items",
              "x-fern-audiences": ["terraform"],
              parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
              responses: { "200": { description: "ok" } },
            },
          },
        },
      };

      const overlay: GatekeeperOverlayDocument = {
        overlay: "1.0.0",
        platformClientOperations: ["GET /accounts"],
        slices: { items: makeTestSlice("items") },
        operations: {
          "GET /accounts/{account_id}/items": makeTestReadOp({
            slice: "items",
            methodName: "listItems",
          }),
          "POST /accounts/{account_id}/items": {
            ...makeTestWriteOp({ slice: "items", methodName: "createItem" }),
            openapiClient: false,
          },
        },
      };

      expect(
        deriveOpenApiClientOperations(doc, overlay, {
          allowedFernAudiences: CLOUDFLARE_ALLOWED_FERN_AUDIENCES,
        }),
      ).toEqual([
        { operationId: "accounts-list", method: "GET", path: "/accounts" },
        { operationId: "items-list", method: "GET", path: "/accounts/{account_id}/items" },
      ]);

      expect(() =>
        deriveOpenApiClientOperations(
          doc,
          { ...overlay, platformClientOperations: ["GET /accounts/{account_id}/terraform-only"] },
          { allowedFernAudiences: CLOUDFLARE_ALLOWED_FERN_AUDIENCES },
        ),
      ).toThrow(/disallowed x-fern-audiences/);
    });

    it("runs generate-openapi via Node, compiles schemaTransforms into an overlay, supports --check, and redacts remote diagnostics", () => {
      const dupOpId = "UNTRUSTED_DUP_OP_ID_CANARY";
      const dupDoc: RawOpenApiDocument = {
        openapi: "3.0.3",
        info: { title: "Dup", version: "1.0.0" },
        paths: {
          "/accounts/{account_id}/a": {
            get: { operationId: dupOpId, responses: { "200": { description: "ok" } } },
          },
          "/accounts/{account_id}/b": {
            get: { operationId: dupOpId, responses: { "200": { description: "ok" } } },
          },
        },
      };
      const dupRaw = Buffer.from(JSON.stringify(dupDoc), "utf8");
      const overlayDoc: GatekeeperOverlayDocument = {
        overlay: "1.0.0",
        slices: { items: makeTestSlice("items") },
        operations: {
          "GET /accounts/{account_id}/a": makeTestReadOp({ slice: "items", methodName: "getA" }),
          "GET /accounts/{account_id}/b": makeTestReadOp({ slice: "items", methodName: "getB" }),
        },
      };

      let remoteDeriveErr = "";
      try {
        runOpenApiGeneration({
          openApiSource: "https://internal.example.com/openapi.json?token=secret-tok",
          raw: dupRaw,
          actualSha: "a".repeat(64),
          overlayDoc,
        });
      } catch (err) {
        remoteDeriveErr = err instanceof Error ? err.message : String(err);
      }
      expect(remoteDeriveErr).toContain("configured OpenAPI URL");
      expect(remoteDeriveErr).not.toContain(dupOpId);
      expect(remoteDeriveErr).not.toContain("secret-tok");

      let paddedRemoteDeriveErr = "";
      try {
        runOpenApiGeneration({
          openApiSource: "  https://internal.example.com/openapi.json?token=secret-tok  ",
          raw: dupRaw,
          actualSha: "a".repeat(64),
          overlayDoc,
        });
      } catch (err) {
        paddedRemoteDeriveErr = err instanceof Error ? err.message : String(err);
      }
      expect(paddedRemoteDeriveErr).toContain("configured OpenAPI URL");
      expect(paddedRemoteDeriveErr).not.toContain(dupOpId);
      expect(paddedRemoteDeriveErr).not.toContain("secret-tok");

      let localDeriveErr = "";
      try {
        runOpenApiGeneration({
          openApiSource: "/tmp/local-openapi.json",
          raw: dupRaw,
          actualSha: "a".repeat(64),
          overlayDoc,
        });
      } catch (err) {
        localDeriveErr = err instanceof Error ? err.message : String(err);
      }
      expect(localDeriveErr).toContain(dupOpId);

      // Valid spec invokes process.execPath with OPENAPI_SCHEMA_BIN, compiles schemaTransforms overlay,
      // passes --overlay to the generator, and verifies --check mode.
      const validDoc: RawOpenApiDocument = {
        openapi: "3.0.3",
        info: { title: "Ok", version: "1.0.0" },
        components: {
          schemas: {
            secret_full: {
              type: "object",
              properties: { name: { type: "string" }, text: { type: "string" } },
            },
          },
        },
        paths: {
          "/accounts/{account_id}/a": {
            get: { operationId: "opA", responses: { "200": { description: "ok" } } },
          },
        },
      };
      const validRaw = Buffer.from(JSON.stringify(validDoc), "utf8");
      const validOverlayDoc: GatekeeperOverlayDocument = {
        overlay: "1.0.0",
        schemaTransforms: [
          {
            kind: "omitSchemaFields",
            sourceSchema: "secret_full",
            targetSchema: "secret_read",
            omitFields: ["text"],
            description: "Omit secret text",
          },
        ],
        slices: { items: makeTestSlice("items") },
        operations: {
          "GET /accounts/{account_id}/a": makeTestReadOp({ slice: "items", methodName: "getA" }),
        },
      };

      const outDir = mkdtempSync(join(tmpdir(), "cf-openapi-test-"));
      try {
        const calls: Array<{ file: string; args: readonly string[]; opts?: { stdio?: unknown } }> = [];
        const fakeExec = vi.fn((file: string, args: readonly string[], opts?: { stdio?: unknown }) => {
          calls.push({ file, args, opts });
          const outIdx = args.indexOf("--out");
          if (outIdx !== -1 && args[outIdx + 1]) {
            mkdirSync(args[outIdx + 1]!, { recursive: true });
            writeFileSync(join(args[outIdx + 1]!, "index.d.ts"), "// generated\n", "utf8");
          }
          return Buffer.alloc(0);
        }) as unknown as typeof import("node:child_process").execFileSync;

        const genResult = runOpenApiGeneration({
          openApiSource: "/tmp/local-openapi.json",
          raw: validRaw,
          actualSha: "b".repeat(64),
          overlayDoc: validOverlayDoc,
          outDir,
          execFile: fakeExec,
        });
        expect(genResult.operationCount).toBe(1);
        expect(genResult.transformActionCount).toBe(1);
        expect(calls).toHaveLength(1);
        expect(calls[0]!.file).toBe(process.execPath);
        expect(calls[0]!.args[0]).toBe(OPENAPI_SCHEMA_BIN);
        expect(calls[0]!.args).toContain("--overlay");
        expect(calls[0]!.opts?.stdio).toBe("inherit");

        // --check succeeds when committed files match generated output
        const checkResult = runOpenApiGeneration({
          openApiSource: "/tmp/local-openapi.json",
          raw: validRaw,
          actualSha: "b".repeat(64),
          overlayDoc: validOverlayDoc,
          outDir,
          checkOnly: true,
          execFile: fakeExec,
        });
        expect(checkResult.operationCount).toBe(1);

        // --check fails when committed output drifts
        writeFileSync(join(outDir, "index.d.ts"), "// drifted\n", "utf8");
        expect(() =>
          runOpenApiGeneration({
            openApiSource: "/tmp/local-openapi.json",
            raw: validRaw,
            actualSha: "b".repeat(64),
            overlayDoc: validOverlayDoc,
            outDir,
            checkOnly: true,
            execFile: fakeExec,
          }),
        ).toThrow(/out of sync/);

        // Remote failure redacts child stderr
        const failingRemoteExec = vi.fn((file: string, args: readonly string[], opts?: { stdio?: unknown }) => {
          calls.push({ file, args, opts });
          throw new Error("CHILD_STDERR_UNTRUSTED_CANARY");
        }) as unknown as typeof import("node:child_process").execFileSync;

        let remoteChildErr = "";
        try {
          runOpenApiGeneration({
            openApiSource: "https://internal.example.com/openapi.json?token=secret-tok",
            raw: validRaw,
            actualSha: "b".repeat(64),
            overlayDoc: validOverlayDoc,
            outDir,
            execFile: failingRemoteExec,
          });
        } catch (err) {
          remoteChildErr = err instanceof Error ? err.message : String(err);
        }
        expect(calls.at(-1)!.opts?.stdio).toBe("pipe");
        expect(remoteChildErr).toContain("configured OpenAPI URL");
        expect(remoteChildErr).not.toContain("CHILD_STDERR_UNTRUSTED_CANARY");
        expect(remoteChildErr).not.toContain("secret-tok");
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    });

    it("passes the repaired OpenAPI document and its matching sha256 when dual-scope routes are repaired", () => {
      const dualScopeDoc: RawOpenApiDocument = {
        openapi: "3.0.3",
        info: { title: "Dual Scope", version: "1.0.0" },
        paths: {
          "/{account_or_zone}/{account_or_zone_id}/access/apps": {
            parameters: [
              { name: "account_or_zone", in: "path", required: true, schema: { type: "string" } },
              { name: "account_or_zone_id", in: "path", required: true, schema: { type: "string" } },
            ],
            get: {
              "x-forge-group-name": "Access",
              "x-fern-audiences": ["sdk"],
              responses: { "200": { description: "ok" } },
            },
          },
        },
      };
      const dualRaw = Buffer.from(JSON.stringify(dualScopeDoc), "utf8");
      const dualOverlay: GatekeeperOverlayDocument = {
        overlay: "1.0.0",
        slices: { items: makeTestSlice("items") },
        operations: {
          "GET /{account_or_zone}/{account_or_zone_id}/access/apps": makeTestReadOp({
            slice: "items",
            methodName: "listApps",
          }),
        },
      };
      const outDir = mkdtempSync(join(tmpdir(), "cf-openapi-repaired-test-"));
      try {
        let capturedSpecPath = "";
        let capturedSha = "";
        let capturedSpecJson = "";
        let capturedOpsJsonl = "";
        const capturingExec = vi.fn((_file: string, args: readonly string[]) => {
          capturedSpecPath = args[1]!;
          capturedSpecJson = readFileSync(capturedSpecPath, "utf8");
          const shaIdx = args.indexOf("--sha256");
          capturedSha = args[shaIdx + 1]!;
          const opsIdx = args.indexOf("--operations");
          capturedOpsJsonl = readFileSync(args[opsIdx + 1]!, "utf8");
          const outIdx = args.indexOf("--out");
          mkdirSync(args[outIdx + 1]!, { recursive: true });
          writeFileSync(join(args[outIdx + 1]!, "index.d.ts"), "// generated\n", "utf8");
          return Buffer.alloc(0);
        }) as unknown as typeof import("node:child_process").execFileSync;

        runOpenApiGeneration({
          openApiSource: "/tmp/local-dual-scope.json",
          raw: dualRaw,
          actualSha: sha256Hex(dualRaw),
          overlayDoc: dualOverlay,
          outDir,
          execFile: capturingExec,
        });

        expect(capturedSpecPath).not.toBe("/tmp/local-dual-scope.json");
        expect(capturedSha).toBe(sha256Hex(Buffer.from(capturedSpecJson, "utf8")));
        const passedDoc = JSON.parse(capturedSpecJson) as {
          paths: Record<string, { get: { operationId?: string } }>;
        };
        const synthesizedId =
          passedDoc.paths["/{account_or_zone}/{account_or_zone_id}/access/apps"]?.get.operationId;
        expect(synthesizedId).toBe("get:/{account_or_zone}/{account_or_zone_id}/access/apps");
        expect(JSON.parse(capturedOpsJsonl.trim())).toMatchObject({
          operationId: synthesizedId,
        });
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    });
  });

  describe("evaluator-gated write safety", () => {
    it("requires explicit resolvedAccess: 'write' before auto-approving createWorkerVersion", () => {
      const createVersionOp =
        CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"];
      expect(createVersionOp?.quirks?.dynamicEvaluator).toBe("worker-version-upload");

      const emptyVerdict = evaluateOperationPolicy(CF_ACTIONS, createVersionOp, {}, {
        "worker-version-upload": () => ({}),
      });
      expect(emptyVerdict.effectiveAccess).toBe("write");
      expect(emptyVerdict.autoApprovable).toBe(false);
      expect(emptyVerdict.delivery).toBe("await-decision");

      const readVerdict = evaluateOperationPolicy(CF_ACTIONS, createVersionOp, {}, {
        "worker-version-upload": () => ({ resolvedAccess: "read" }),
      });
      expect(readVerdict.effectiveAccess).toBe("write");
      expect(readVerdict.autoApprovable).toBe(false);
      expect(readVerdict.delivery).toBe("await-decision");

      const confirmedVerdict = evaluateOperationPolicy(CF_ACTIONS, createVersionOp, {}, {
        "worker-version-upload": () => ({ resolvedAccess: "write" }),
      });
      expect(confirmedVerdict.effectiveAccess).toBe("write");
      expect(confirmedVerdict.autoApprovable).toBe(true);
      expect(confirmedVerdict.delivery).toBe("continue-with-simulation");
    });
  });

  describe("upstream-errors helpers", () => {
    function validateTestDashboardParam(name: string, val: string): boolean {
      return name === "account_id" ? /^[a-f0-9]{32}$/.test(val) : /^[a-z0-9-]+$/.test(val);
    }

    it("extracts envelope error codes and parses Retry-After / RateLimit-Reset headers", () => {
      expect(extractEnvelopeErrorCodes({ errors: [{ code: 10007 }, { code: "bad" }] })).toEqual([
        10007,
      ]);
      // Breadth-first extraction preserves top-level routing code 7003 ahead of 15 nested error_chain codes,
      // and truncation past the 16-code cap keeps observerIndeterminate: true instead of a definitive denial.
      const nested15 = Array.from({ length: 15 }, (_, idx) => ({ code: 20001 + idx }));
      const nestedOverflow403 = classifyCloudflareUpstreamError({
        status: 403,
        method: "GET",
        path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge/settings",
        slice: CF_SLICES["worker-script"],
        body: {
          success: false,
          errors: [
            { code: 10023, message: "Denied", error_chain: nested15 },
            { code: 7003, message: "Could not route" },
          ],
        },
      });
      expect(nestedOverflow403.codes).toHaveLength(16);
      expect(nestedOverflow403.codes).toContain(7003);
      expect(nestedOverflow403.observerIndeterminate).toBe(true);
      // Even when 16 top-level codes precede an unseen 17th code, truncation forces observerIndeterminate: true.
      const flatOverflow403 = classifyCloudflareUpstreamError({
        status: 403,
        method: "GET",
        path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge/settings",
        slice: CF_SLICES["worker-script"],
        body: {
          success: false,
          errors: [
            { code: 10023, message: "Denied" },
            ...nested15,
            { code: 7003, message: "Truncated routing code" },
          ],
        },
      });
      expect(flatOverflow403.codes).toHaveLength(16);
      expect(flatOverflow403.observerIndeterminate).toBe(true);
      // Deeply nested error_chain past DEFAULT_MAX_ERROR_CHAIN_DEPTH also marks extraction truncated.
      const deepChain403 = classifyCloudflareUpstreamError({
        status: 403,
        method: "GET",
        path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge/settings",
        slice: CF_SLICES["worker-script"],
        body: {
          success: false,
          errors: [
            {
              code: 10023,
              error_chain: [
                {
                  code: 1,
                  error_chain: [
                    {
                      code: 2,
                      error_chain: [
                        {
                          code: 3,
                          error_chain: [
                            { code: 4, error_chain: [{ code: 7003 }] },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      expect(deepChain403.observerIndeterminate).toBe(true);
      expect(parseRetryAfterSeconds("42")).toBe(42);
      expect(parseRetryAfterSeconds("7200")).toBe(7200);
      expect(parseRetryAfterSeconds("invalid")).toBeUndefined();
      expect(parseRateLimitResetSeconds("1015", 1000_000)).toBe(15);
      expect(parseRateLimitResetSeconds("8200", 1000_000)).toBe(7200);
      expect(parseRateLimitResetSeconds("999", 1000_000)).toBeUndefined();
      const nowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
      const twoHoursLater = new Date(nowMs + 7200 * 1000).toUTCString();
      expect(parseRetryAfterSeconds(twoHoursLater, null, nowMs)).toBe(7200);

      // classifyCloudflareUpstreamError preserves long Retry-After delays (> 3600s) verbatim
      const longRateLimit = classifyCloudflareUpstreamError({
        status: 429,
        method: "GET",
        path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge/settings",
        slice: CF_SLICES["worker-script"],
        body: { success: false, errors: [{ code: 971, message: "Rate limited" }] },
        retryAfterHeader: "7200",
      });
      expect(longRateLimit.kind).toBe("rate_limited");
      expect(longRateLimit.retryAfterSeconds).toBe(7200);
      expect(longRateLimit.steps.join(" ")).toContain("7200 seconds");
    });

    it("builds safe dashboard URLs and falls back to dashboardOrigin on unsafe segments", () => {
      const safeUrl = buildSafeUpstreamDashboardUrl({
        dashboardOrigin: "https://dash.example.com",
        dashboardPathTemplate: "/{account_id}/workers/{script_name}",
        boundValues: { account_id: "0123456789abcdef0123456789abcdef", script_name: "my-worker" },
        validateParam: validateTestDashboardParam,
      });
      expect(safeUrl).toBe(
        "https://dash.example.com/0123456789abcdef0123456789abcdef/workers/my-worker",
      );

      const rejected = buildSafeUpstreamDashboardUrl({
        dashboardOrigin: "https://dash.example.com",
        dashboardPathTemplate: "/{account_id}/workers/{script_name}",
        boundValues: { account_id: "0123456789abcdef0123456789abcdef", script_name: "../evil" },
        validateParam: validateTestDashboardParam,
      });
      expect(rejected).toBe("https://dash.example.com/");
    });

    it("classifies HTTP status + envelope error codes with slice remediation", () => {
      const remediation = {
        dashboardPath: "/{account_id}/widgets",
        requiredPermissions: ["Widgets: Read"],
        enablementSummary: "Enable widgets.",
        enablementSteps: ["Open Widgets."],
        errorCodes: {
          "10023": {
            kind: "missing_permission" as const,
            action: "reconnect_token" as const,
            summary: "Not authorized for widgets.",
            steps: ["Reconnect with Widgets scope."],
          },
        },
      };

      const classified = classifyUpstreamHttpError({
        providerName: "Example",
        status: 403,
        body: { errors: [{ code: 10023, message: "secret internal detail" }] },
        remediation,
        dashboardOrigin: "https://dash.example.com",
        boundValues: { account_id: "0123456789abcdef0123456789abcdef" },
        validateDashboardParam: (name, val) =>
          name === "account_id" && /^[a-f0-9]{32}$/.test(val),
        routeTemplate: "/accounts/{account_id}/widgets",
        authFailureCodes: new Set([6003]),
        rateLimitCodes: new Set([971]),
      });

      expect(classified.kind).toBe("missing_permission");
      expect(classified.action).toBe("reconnect_token");
      expect(classified.confidence).toBe("exact-code");
      expect(classified.dashboardUrl).toBe(
        "https://dash.example.com/0123456789abcdef0123456789abcdef/widgets",
      );

      const err = new GatekeeperUpstreamError(
        "Example",
        "GET",
        "/accounts/0123456789abcdef0123456789abcdef/widgets",
        classified,
      );
      expect(err.name).toBe("GatekeeperUpstreamError");
      expect(err.message).toContain("Not authorized for widgets.");
      expect(err.message).not.toContain("secret internal detail");
      expect(err.message).toContain("Dashboard: https://dash.example.com/");
    });

    it("preserves indeterminate platform verdicts over slice-level error codes", () => {
      const remediation = {
        dashboardPath: "/{account_id}/widgets",
        requiredPermissions: ["Widgets: Read"],
        enablementSummary: "Enable widgets.",
        enablementSteps: ["Open Widgets."],
        errorCodes: {
          "10007": {
            kind: "resource_not_found" as const,
            action: "check_input" as const,
            summary: "Widget not found.",
            steps: ["Verify widget name."],
          },
        },
      };

      const classified = classifyUpstreamHttpError({
        providerName: "Example",
        status: 404,
        body: { errors: [{ code: 7003 }, { code: 10007 }] },
        remediation,
        dashboardOrigin: "https://dash.example.com",
        boundValues: { account_id: "0123456789abcdef0123456789abcdef" },
        validateDashboardParam: (name, val) =>
          name === "account_id" && /^[a-f0-9]{32}$/.test(val),
        routeTemplate: "/accounts/{account_id}/widgets",
        classifyPlatformCode: ({ status, codes }) => {
          if (codes.includes(7003)) {
            return {
              kind: "unknown",
              action: "check_input",
              confidence: "exact-code",
              httpStatus: status,
              codes,
              matchedCode: 7003,
              retryable: false,
              observerIndeterminate: true,
              summary: "Routing failure 7003.",
              steps: ["Verify endpoint path."],
              requiredPermissions: [],
            };
          }
          return undefined;
        },
      });

      expect(classified.matchedCode).toBe(7003);
      expect(classified.kind).toBe("unknown");
      expect(classified.observerIndeterminate).toBe(true);
    });

    it("classifies 408 and 5xx as verify_state (non-retryable) when mayHaveMutated is true", () => {
      const write504 = classifyUpstreamHttpError({
        providerName: "Example",
        status: 504,
        mayHaveMutated: true,
      });
      expect(write504.kind).toBe("upstream_transient");
      expect(write504.action).toBe("verify_state");
      expect(write504.retryable).toBe(false);
      expect(write504.observerIndeterminate).toBe(true);

      const write408 = classifyUpstreamHttpError({
        providerName: "Example",
        status: 408,
        mayHaveMutated: true,
      });
      expect(write408.kind).toBe("upstream_transient");
      expect(write408.action).toBe("verify_state");
      expect(write408.retryable).toBe(false);
      expect(write408.observerIndeterminate).toBe(true);

      const read504 = classifyUpstreamHttpError({
        providerName: "Example",
        status: 504,
        mayHaveMutated: false,
      });
      expect(read504.kind).toBe("upstream_transient");
      expect(read504.action).toBe("retry_later");
      expect(read504.retryable).toBe(true);
      expect(read504.observerIndeterminate).toBe(true);
    });

    it("omits broken 'Open undefined' remediation links when dashboardOrigin is not configured", () => {
      const err402 = classifyUpstreamHttpError({
        providerName: "Acme",
        status: 402,
        routeTemplate: "/accounts/{account_id}/items",
      });
      expect(err402.kind).toBe("payment_required");
      expect(err402.observerIndeterminate).toBe(true);
      expect(err402.dashboardUrl).toBeUndefined();
      expect(err402.steps.join(" ")).not.toContain("undefined");

      // HTTP 402 stays observerIndeterminate: true even when the body carries a slice or platform permission code (10104 or 9109)
      const accountId = "0123456789abcdef0123456789abcdef";
      const telemetry402With10104 = classifyCloudflareUpstreamError({
        status: 402,
        method: "POST",
        path: `/accounts/${accountId}/workers/observability/telemetry/query`,
        boundValues: { account_id: accountId },
        body: { success: false, errors: [{ code: 10104, message: "Permission denied" }] },
      });
      expect(telemetry402With10104.matchedCode).toBe(10104);
      expect(telemetry402With10104.observerIndeterminate).toBe(true);

      const telemetry402With9109 = classifyCloudflareUpstreamError({
        status: 402,
        method: "POST",
        path: `/accounts/${accountId}/workers/observability/telemetry/query`,
        boundValues: { account_id: accountId },
        body: { success: false, errors: [{ code: 9109, message: "Unauthorized" }] },
      });
      expect(telemetry402With9109.matchedCode).toBe(9109);
      expect(telemetry402With9109.observerIndeterminate).toBe(true);
      expect(err402.steps[0]).toMatch(/Acme billing settings/i);

      const err402Exact = classifyUpstreamHttpError({
        providerName: "Acme",
        status: 402,
        routeTemplate: "/accounts/{account_id}/items",
        body: { errors: [{ code: 40201 }] },
        remediation: {
          dashboardPath: "/{account_id}/billing",
          requiredPermissions: ["Items: Read"],
          enablementSummary: "Enable billing.",
          enablementSteps: ["Add a payment method."],
          errorCodes: {
            "40201": {
              kind: "payment_required",
              action: "open_dashboard",
              summary: "Paid plan required.",
              steps: ["Upgrade your plan."],
            },
          },
        },
      });
      expect(err402Exact.kind).toBe("payment_required");
      expect(err402Exact.observerIndeterminate).toBe(true);

      const err403 = classifyUpstreamHttpError({
        providerName: "Acme",
        status: 403,
        routeTemplate: "/accounts/{account_id}/items",
      });
      expect(err403.dashboardUrl).toBeUndefined();
      expect(err403.steps.join(" ")).not.toContain("undefined");
      expect(err403.steps.join(" ")).toMatch(/Acme account permissions/i);

      const err403WithRemediation = classifyUpstreamHttpError({
        providerName: "Acme",
        status: 403,
        routeTemplate: "/accounts/{account_id}/items",
        slice: {
          id: "items",
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
        remediation: {
          dashboardPath: "/{account_id}/items",
          requiredPermissions: ["Items: Read"],
          enablementSummary: "Enable Items on the account.",
          enablementSteps: ["Enable Items."],
        },
      });
      expect(err403WithRemediation.dashboardUrl).toBeUndefined();
      expect(err403WithRemediation.steps.join(" ")).not.toContain("undefined");
      expect(err403WithRemediation.steps.join(" ")).toContain("Enable Items on the account.");
    });

    it("uses identical unknown-outcome status semantics in classifyUpstreamHttpError for 202, 303, 408, and 5xx", () => {
      for (const status of [202, 303, 408, 502]) {
        const remediated = classifyUpstreamHttpError({
          providerName: "Acme",
          dashboardOrigin: "https://dash.acme.example",
          status,
          mayHaveMutated: true,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        });
        expect(remediated.action).toBe("verify_state");
        expect(remediated.retryable).toBe(false);
        expect(remediated.observerIndeterminate).toBe(true);
      }
    });

    it("treats explicit idempotent executionOutcome as authoritative over legacy mayHaveMutated on 408 and 5xx", () => {
      const idempotentRetrySpec: GatekeeperExecutionOutcomeSpec = {
        idempotent: true,
        claimBeforeApply: false,
        retryableHttpStatuses: [401, 408, 429],
        outcomeUnknownHttpStatuses: [],
        retry5xx: true,
        unknownOnPostDispatchTransportError: false,
        preDispatchRetryableStatuses: [401, 408, 429],
        timeoutMs: 30_000,
      };
      for (const status of [408, 502]) {
        const withPolicy = classifyUpstreamHttpError({
          providerName: "Acme",
          dashboardOrigin: "https://dash.acme.example",
          status,
          mayHaveMutated: true,
          executionOutcome: idempotentRetrySpec,
        });
        expect(withPolicy.action).toBe("retry_later");
        expect(withPolicy.retryable).toBe(true);

        const legacyFallback = classifyUpstreamHttpError({
          providerName: "Acme",
          dashboardOrigin: "https://dash.acme.example",
          status,
          mayHaveMutated: true,
        });
        expect(legacyFallback.action).toBe("verify_state");
        expect(legacyFallback.retryable).toBe(false);
      }
    });
  });

  it("rejects retryableHttpStatuses 2xx/3xx/5xx/408 and invalid executionOutcome invariants at compile time", () => {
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
    const makeSingleOpOverlay = (
      executionOutcome: NonNullable<
        GatekeeperOverlayDocument["operations"][string]["executionOutcome"]
      >,
    ) =>
      defineGatekeeperPolicy({
        overlay: "outcome-contract-check",
        slices: { s: makeTestSlice("s") },
        operations: {
          "POST /accounts/{account_id}/items": makeTestWriteOp({
            family: "Test",
            slice: "s",
            methodName: "createItem",
            actionKind: { tag: "test.item.create", label: "Create item" },
            executionOutcome,
          }),
        },
      });

    expect(() =>
      compileWithForge(
        openApi,
        makeSingleOpOverlay({
          claimBeforeApply: true,
          retry5xx: false,
          retryableHttpStatuses: [429, 503],
          outcomeUnknownHttpStatuses: [408, 500, 502, 504],
          unknownOnPostDispatchTransportError: true,
          preDispatchRetryableStatuses: [401, 408, 429],
          timeoutMs: 30_000,
        }),
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/retryableHttpStatuses cannot include 5xx status\(es\)\s*\[503\] when retry5xx=false/);

    expect(() =>
      compileWithForge(
        openApi,
        makeSingleOpOverlay({
          claimBeforeApply: false,
          retry5xx: false,
          retryableHttpStatuses: [429],
          outcomeUnknownHttpStatuses: [408],
          unknownOnPostDispatchTransportError: true,
          preDispatchRetryableStatuses: [401, 408, 429],
          timeoutMs: 30_000,
        }),
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/can report ActionOutcomeUnknownError and must set claimBeforeApply=true/);

    const invalidRetryStatusCases: ReadonlyArray<readonly [readonly number[], RegExp]> = [
      [[200, 429], /retryableHttpStatuses cannot include 2xx status 200/],
      [[303, 429], /retryableHttpStatuses cannot include 3xx status\(es\) \[303\] unless idempotent=true/],
      [[408, 429], /cannot include 408 in retryableHttpStatuses unless idempotent=true/],
    ];
    for (const [statuses, pattern] of invalidRetryStatusCases) {
      expect(() =>
        compileWithForge(
          openApi,
          makeSingleOpOverlay({
            claimBeforeApply: true,
            retry5xx: false,
            retryableHttpStatuses: [...statuses],
            outcomeUnknownHttpStatuses: statuses.includes(408) ? [] : [408],
            unknownOnPostDispatchTransportError: true,
            preDispatchRetryableStatuses: [401, 408, 429],
            timeoutMs: 30_000,
          }),
          TEST_FORGE_COMPILE_OPTIONS,
        ),
      ).toThrow(pattern);
    }

    expect(() =>
      compileWithForge(
        openApi,
        makeSingleOpOverlay({
          claimBeforeApply: false,
          retry5xx: true,
          retryableHttpStatuses: [429],
          outcomeUnknownHttpStatuses: [],
          unknownOnPostDispatchTransportError: true,
          preDispatchRetryableStatuses: [401, 408, 429],
          timeoutMs: 30_000,
        }),
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/cannot set retry5xx=true unless idempotent=true/);

    expect(() =>
      compileWithForge(
        openApi,
        makeSingleOpOverlay({
          claimBeforeApply: false,
          retry5xx: false,
          retryableHttpStatuses: [429],
          outcomeUnknownHttpStatuses: [],
          unknownOnPostDispatchTransportError: false,
          preDispatchRetryableStatuses: [401, 408, 429],
          timeoutMs: 30_000,
        }),
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/cannot set unknownOnPostDispatchTransportError=false unless idempotent=true/);
  });

  it("classifies non-idempotent 408 and 5xx mutations as outcome-unknown verify_state while keeping 429 and reads retryable", () => {
    const workerSlice = CF_SLICES["worker-script"];
    const createTimeout = classifyCloudflareUpstreamError({
      status: 408,
      method: "POST",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/workers",
      slice: workerSlice,
      boundValues: { account_id: "0123456789abcdef0123456789abcdef" },
    });
    expect(createTimeout.kind).toBe("unknown");
    expect(createTimeout.action).toBe("verify_state");
    expect(createTimeout.retryable).toBe(false);
    expect(createTimeout.observerIndeterminate).toBe(true);
    expect(createTimeout.summary).toMatch(/outcome unknown/i);

    const create502 = classifyCloudflareUpstreamError({
      status: 502,
      method: "POST",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/workers",
      slice: workerSlice,
      boundValues: { account_id: "0123456789abcdef0123456789abcdef" },
    });
    expect(create502.kind).toBe("unknown");
    expect(create502.action).toBe("verify_state");
    expect(create502.retryable).toBe(false);

    const create429 = classifyCloudflareUpstreamError({
      status: 429,
      method: "POST",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/workers",
      slice: workerSlice,
      boundValues: { account_id: "0123456789abcdef0123456789abcdef" },
    });
    expect(create429.kind).toBe("rate_limited");
    expect(create429.action).toBe("retry_later");
    expect(create429.retryable).toBe(true);

    const read408 = classifyCloudflareUpstreamError({
      status: 408,
      method: "GET",
      path: "/accounts/0123456789abcdef0123456789abcdef/workers/scripts/edge/settings",
      slice: workerSlice,
      boundValues: { account_id: "0123456789abcdef0123456789abcdef", script_name: "edge" },
    });
    expect(read408.kind).toBe("upstream_transient");
    expect(read408.action).toBe("retry_later");
    expect(read408.retryable).toBe(true);

    const telemetryQueryOp = CF_OPERATIONS["POST /accounts/{account_id}/workers/observability/telemetry/query"];
    expect(telemetryQueryOp.executionOutcome?.claimBeforeApply).toBe(true);
    expect(telemetryQueryOp.executionOutcome?.outcomeUnknownHttpStatuses).toContain(408);
    expect(telemetryQueryOp.executionOutcome?.unknownOnPostDispatchTransportError).toBe(true);
  });

  it("compiles observability confinement specs into CF_OPERATIONS for query, keys, and values", () => {
    const queryOp = CF_OPERATIONS["POST /accounts/{account_id}/workers/observability/telemetry/query"];
    const keysOp = CF_OPERATIONS["POST /accounts/{account_id}/workers/observability/telemetry/keys"];
    const valuesOp = CF_OPERATIONS["POST /accounts/{account_id}/workers/observability/telemetry/values"];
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
            enablementSummary: "Enable Workers Scripts",
            enablementSteps: ["Open Workers Scripts"],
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

    // Multipart 2xx response with wrong blobTransport direction="upload" must fail closed.
    expect(() =>
      compileWithForge(
        makeDownloadOpenApi(true),
        baseOverlay({
          direction: "upload",
          mediaTypes: ["multipart/form-data"],
          maxBytes: 1024,
          timeoutMs: 30_000,
          upload: {
            metadataPartName: "metadata",
            metadataFilename: "metadata.json",
            reservedPartNames: ["metadata"],
            maxParts: 10,
            maxStoredTotalBytes: 1024,
            fileSweepGraceMs: 60_000,
            maxPartPreviewBytes: 512,
            maxTotalPreviewBytes: 1024,
            maxDescriptionBytes: 2048,
            storageStrategy: "action-file-store",
          },
        }) as never,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/declares blobTransport\.direction="upload" but requires direction="download"/);

    // Multipart 2xx response whose blobTransport.mediaTypes omits either documented response format must fail closed.
    expect(() =>
      compileWithForge(
        makeDownloadOpenApi(true),
        baseOverlay({
          direction: "download",
          mediaTypes: ["application/javascript"],
          maxBytes: 1024,
          timeoutMs: 30_000,
          download: { binaryMediaTypes: ["application/wasm"], binaryExtensions: [".wasm"] },
        }) as never,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/blobTransport\.mediaTypes must include "multipart\/form-data"/);
    expect(() =>
      compileWithForge(
        makeDownloadOpenApi(true),
        baseOverlay({
          direction: "download",
          mediaTypes: ["multipart/form-data"],
          maxBytes: 1024,
          timeoutMs: 30_000,
          download: { binaryMediaTypes: ["application/wasm"], binaryExtensions: [".wasm"] },
        }) as never,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/blobTransport\.mediaTypes must include "application\/javascript"/);

    // Multipart 2xx response with matching direction="download" compiles cleanly.
    const compiled = compileWithForge(
      makeDownloadOpenApi(true),
      baseOverlay({
        direction: "download",
        mediaTypes: ["application/javascript", "multipart/form-data"],
        maxBytes: 1024,
        timeoutMs: 30_000,
        download: {
          binaryMediaTypes: ["application/wasm"],
          binaryExtensions: [".wasm"],
        },
      }) as never,
      { forgePackageVersion: "0.4.0-test" },
    );
    expect(
      compiled.operations["GET /accounts/{account_id}/workers/scripts/{script_name}"]?.blobTransport
        ?.direction,
    ).toBe("download");

    // Non-multipart JSON response declaring blobTransport must fail.
    expect(() =>
      compileWithForge(
        makeDownloadOpenApi(false),
        baseOverlay({
          direction: "download",
          mediaTypes: ["application/javascript"],
          maxBytes: 1024,
          timeoutMs: 30_000,
          download: {
            binaryMediaTypes: ["application/wasm"],
            binaryExtensions: [".wasm"],
          },
        }) as never,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/neither its OpenAPI response media types nor semantics use multipart\/binary transport/);
  });

  it("enforces responseProjection.omitFields on Forge-sensitive read response fields", () => {
    const settingsOp = CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}/settings"];
    const versionOp = CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}"];
    expect(settingsOp?.responseProjection?.omitFields).toContain("result.bindings[].text");
    expect(versionOp?.responseProjection?.omitFields).toContain(
      "result.resources.bindings[].text",
    );

    const openApiWithSensitiveResponse = {
      openapi: "3.1.0",
      info: { title: "Sensitive Read Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/demo/secret-read": {
          get: {
            operationId: "demo_secret_read",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        success: { type: "boolean" },
                        result: {
                          type: "object",
                          properties: {
                            id: { type: "string" },
                            secret_value: { type: "string", "x-forge-sensitive": true },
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
      },
    };
    const baseOverlay = {
      overlayVersion: "1",
      vendor: "cloudflare",
      slices: {
        demo: {
          id: "demo",
          title: "Demo",
          boundParams: ["account_id"],
          subresourceFragments: [{ name: "account", param: "account_id" }],
          observerStrategy: "account-or-role-check",
          remediation: {
            dashboardPath: "/{account_id}/demo",
            requiredPermissions: ["Demo:Read"],
            enablementSummary: "Enable Demo",
            enablementSteps: ["Open Demo"],
            errorCodes: {},
          },
        },
      },
      operations: {
        "GET /accounts/{account_id}/demo/secret-read": {
          family: "Demo",
          slice: "demo",
          methodName: "getSecretRead",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    };

    expect(() =>
      compileWithForge(openApiWithSensitiveResponse as never, baseOverlay as never, {
        openApiUrl: "synthetic",
      }),
    ).toThrow(/exposes Forge-sensitive response fields.*secret_value.*must declare responseProjection\.omitFields/);
    const validOverlay = {
      ...baseOverlay,
      operations: {
        "GET /accounts/{account_id}/demo/secret-read": {
          ...baseOverlay.operations["GET /accounts/{account_id}/demo/secret-read"],
          responseProjection: { omitFields: ["result.secret_value"] },
        },
      },
    };
    const compiled = compileWithForge(openApiWithSensitiveResponse as never, validOverlay as never, {
      openApiUrl: "synthetic",
    });
    expect(compiled.operations["GET /accounts/{account_id}/demo/secret-read"]?.responseProjection?.omitFields).toEqual([
      "result.secret_value",
    ]);

    // Thread #11: non-existent terminal field and Object.prototype keys like toString must fail path validation.
    const badTerminalOverlay = {
      ...baseOverlay,
      operations: {
        "GET /accounts/{account_id}/demo/secret-read": {
          ...baseOverlay.operations["GET /accounts/{account_id}/demo/secret-read"],
          responseProjection: { omitFields: ["result.secret_value", "result.does_not_exist"] },
        },
      },
    };
    expect(() =>
      compileWithForge(openApiWithSensitiveResponse as never, badTerminalOverlay as never, {
        openApiUrl: "synthetic",
      }),
    ).toThrow(/responseProjection\.omitFields references path "result\.does_not_exist" not found/);

    const protoKeyOverlay = {
      ...baseOverlay,
      operations: {
        "GET /accounts/{account_id}/demo/secret-read": {
          ...baseOverlay.operations["GET /accounts/{account_id}/demo/secret-read"],
          responseProjection: { omitFields: ["result.secret_value", "result.toString"] },
        },
      },
    };
    expect(() =>
      compileWithForge(openApiWithSensitiveResponse as never, protoKeyOverlay as never, {
        openApiUrl: "synthetic",
      }),
    ).toThrow(/responseProjection\.omitFields references path "result\.toString" not found/);

    // Thread #20 & #26: OpenAPI response x-forge-sensitive inside additionalProperties and literal dotted keys.
    const openApiWithMapAndDottedKey = {
      openapi: "3.1.0",
      info: { title: "Map & Dotted Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/demo/map-read": {
          get: {
            operationId: "demo_map_read",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        success: { type: "boolean" },
                        result: {
                          type: "object",
                          properties: {
                            env: {
                              type: "object",
                              additionalProperties: {
                                type: "object",
                                properties: {
                                  text: { type: "string", "x-forge-sensitive": true },
                                },
                              },
                            },
                            "a.b": { type: "string", "x-forge-sensitive": true },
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
      },
    };
    const mapBaseOverlay = {
      ...baseOverlay,
      operations: {
        "GET /accounts/{account_id}/demo/map-read": {
          family: "Demo",
          slice: "demo",
          methodName: "getMapRead",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    };
    expect(() =>
      compileWithForge(openApiWithMapAndDottedKey as never, mapBaseOverlay as never, {
        openApiUrl: "synthetic",
      }),
    ).toThrow(/result\.env\.\*\.text/);

    // Covering result.env.*.text still rejects literal dotted property "a.b" when omitted as unescaped result.a.b.
    const unescapedDottedOverlay = {
      ...baseOverlay,
      operations: {
        "GET /accounts/{account_id}/demo/map-read": {
          ...mapBaseOverlay.operations["GET /accounts/{account_id}/demo/map-read"],
          responseProjection: { omitFields: ["result.env.*.text", "result.a.b"] },
        },
      },
    };
    expect(() =>
      compileWithForge(openApiWithMapAndDottedKey as never, unescapedDottedOverlay as never, {
        openApiUrl: "synthetic",
      }),
    ).toThrow(/responseProjection\.omitFields references path "result\.a\.b" not found/);

    // Covering the entire map ancestor (result.env) and the whole result object satisfies sensitivity.
    const ancestorCoveredOverlay = {
      ...baseOverlay,
      operations: {
        "GET /accounts/{account_id}/demo/map-read": {
          ...mapBaseOverlay.operations["GET /accounts/{account_id}/demo/map-read"],
          responseProjection: { omitFields: ["result"] },
        },
      },
    };
    expect(
      compileWithForge(openApiWithMapAndDottedKey as never, ancestorCoveredOverlay as never, {
        openApiUrl: "synthetic",
      }).operations["GET /accounts/{account_id}/demo/map-read"]?.responseProjection?.omitFields,
    ).toEqual(["result"]);

    // Threads #3 & #7 (PR 6): Cyclic $ref schemas and OpenAPI 3.1 keywords fail closed on nested sensitive fields until omitted.
    const compileDemo = (path: string, resultSchema: unknown, omitFields?: string[], schemas?: Record<string, unknown>) =>
      compileWithForge(
        {
          openapi: "3.1.0",
          info: { title: "Demo", version: "1.0.0" },
          ...(schemas ? { components: { schemas } } : {}),
          paths: {
            [path]: {
              get: {
                operationId: "demo_op",
                parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
                responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object", properties: { result: resultSchema } } } } } },
              },
            },
          },
        } as never,
        {
          ...baseOverlay,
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
    const treePath = "/accounts/{account_id}/demo/tree";
    const treeSchemas = { Node: { type: "object", properties: { secret: sens, next: { $ref: "#/components/schemas/Node" } } } };
    expect(() => compileDemo(treePath, { $ref: "#/components/schemas/Node" }, undefined, treeSchemas)).toThrow(/result\.next|result\.secret/);
    expect(() => compileDemo(treePath, { $ref: "#/components/schemas/Node" }, ["result.secret"], treeSchemas)).toThrow(/result\.next/);
    expect(compileDemo(treePath, { $ref: "#/components/schemas/Node" }, ["result.secret", "result.next"], treeSchemas)).toEqual(["result.next", "result.secret"]);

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

    // Non-200 success (201, 2XX), +json media types, and default responses are checked symmetrically
    for (const [status, media] of [["201", "application/json"], ["2XX", "application/vnd.api+json"], ["default", "application/json"]] as const) {
      const doc = {
        openapi: "3.1.0",
        info: { title: "Demo", version: "1.0.0" },
        paths: { "/accounts/{account_id}/demo/secret-read": { get: { operationId: "demo_secret_read", parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }], responses: { [status]: { description: "OK", content: { [media]: { schema: { type: "object", properties: { result: { type: "object", properties: { secret: sens } } } } } } } } } } },
      };
      expect(() => compileWithForge(doc as never, baseOverlay as never, { openApiUrl: "synthetic" })).toThrow(/result\.secret.*must declare responseProjection\.omitFields/);
      const withOmit = { ...baseOverlay, operations: { "GET /accounts/{account_id}/demo/secret-read": { ...baseOverlay.operations["GET /accounts/{account_id}/demo/secret-read"], responseProjection: { omitFields: ["result.secret"] } } } };
      expect(compileWithForge(doc as never, withOmit as never, { openApiUrl: "synthetic" }).operations["GET /accounts/{account_id}/demo/secret-read"]?.responseProjection?.omitFields).toEqual(["result.secret"]);
    }
  });

  it("evaluates worker-version-upload and worker-script-delete dynamic policies with fail-closed resolvedAccess and fullReplaceProjection", () => {
    const uploadOp = cfPolicyResolver.getCompiledOperation(
      "POST /accounts/{account_id}/workers/scripts/{script_name}/versions",
    );
    expect(uploadOp).toBeDefined();
    expect(uploadOp!.stateMapping?.fullReplaceProjection).toBeDefined();
    expect(uploadOp!.stateMapping?.fullReplaceProjection?.fieldRules.compatibility_flags?.isSetArray).toBe(true);

    // Code-only upload with known live runtime stays auto-approvable
    const codeOnly = cfPolicyResolver.evaluateCompiledOperationPolicy(uploadOp!, {
      keep_bindings: true,
      bindings_inherit: "strict",
      keep_assets: true,
      liveBindingsKnown: true,
      hasLiveBindings: false,
      removedInheritedBindingCount: 0,
      liveAssetsKnown: true,
      hasLiveAssets: false,
      liveRuntimeKnown: true,
      runtimeChangedKeys: [],
      runtimeClearedKeys: [],
      previewsEnabledKnown: true,
      previewsEnabled: false,
      displacesDeployableVersion: false,
      displacesRetentionVersion: false,
    });
    expect(codeOnly.autoApprovable).toBe(true);
    expect(codeOnly.delivery).toBe("continue-with-simulation");
    expect(codeOnly.actionKind?.tag).toBe("worker.version.upload");

    // Unknown liveRuntimeKnown fails closed to manual approval
    const unknownRuntime = cfPolicyResolver.evaluateCompiledOperationPolicy(uploadOp!, {
      keep_bindings: true,
      bindings_inherit: "strict",
      keep_assets: true,
      liveBindingsKnown: true,
      removedInheritedBindingCount: 0,
      liveAssetsKnown: true,
      liveRuntimeKnown: false,
      previewsEnabledKnown: true,
      previewsEnabled: false,
    });
    expect(unknownRuntime.autoApprovable).toBe(false);
    expect(unknownRuntime.actionKind?.tag).toBe("worker.version.upload_config");
    expect(unknownRuntime.escalationReason).toMatch(/cannot verify live runtime settings/);

    // Cleared runtime settings, unmodeled dropped keys, and unreadable write fields escalate
    const clearedSettings = cfPolicyResolver.evaluateCompiledOperationPolicy(uploadOp!, {
      keep_bindings: true,
      bindings_inherit: "strict",
      keep_assets: true,
      liveBindingsKnown: true,
      removedInheritedBindingCount: 0,
      liveAssetsKnown: true,
      liveRuntimeKnown: true,
      runtimeChangedKeys: ["limits"],
      runtimeClearedKeys: ["limits"],
      unmodeledDroppedKeys: ["assets"],
      previewsEnabledKnown: true,
      previewsEnabled: false,
    });
    expect(clearedSettings.autoApprovable).toBe(false);
    expect(clearedSettings.escalationReason).toMatch(/clears limits/);
    expect(clearedSettings.escalationReason).toMatch(/non-round-trippable live Worker settings/);

    // First-version uploads require manual approval even with no config changes and previews disabled
    const createVersionOp = cfPolicyResolver.getCompiledOperation(
      "POST /accounts/{account_id}/workers/workers/{worker_id}/versions",
    );
    expect(createVersionOp).toBeDefined();
    const firstCreateVersion = cfPolicyResolver.evaluateCompiledOperationPolicy(createVersionOp!, {
      isZeroVersion: true,
      keep_bindings: true,
      liveBindingsKnown: true,
      removedInheritedBindingCount: 0,
      liveAssetsKnown: true,
      liveRuntimeKnown: true,
      runtimeChangedKeys: [],
      runtimeClearedKeys: [],
      previewsEnabledKnown: true,
      previewsEnabled: false,
    });
    expect(firstCreateVersion.autoApprovable).toBe(false);
    expect(firstCreateVersion.delivery).toBe("continue-with-simulation");
    expect(firstCreateVersion.actionKind?.tag).toBe("worker.resource.version.create_config");
    expect(firstCreateVersion.escalationReason).toMatch(/initial version for a 0-version Worker/);
    expect(uploadOp!.stateMapping?.provisionalId?.prefix).toBe("prov:ver:");
    expect(createVersionOp!.stateMapping?.provisionalId?.prefix).toBe("prov:ver:");

    const firstMultipartUpload = cfPolicyResolver.evaluateCompiledOperationPolicy(uploadOp!, {
      isZeroVersion: true,
      keep_bindings: true,
      liveBindingsKnown: true,
      removedInheritedBindingCount: 0,
      liveAssetsKnown: true,
      liveRuntimeKnown: true,
      runtimeChangedKeys: [],
      runtimeClearedKeys: [],
      previewsEnabledKnown: true,
      previewsEnabled: false,
    });
    expect(firstMultipartUpload.autoApprovable).toBe(false);
    expect(firstMultipartUpload.delivery).toBe("continue-with-simulation");
    expect(firstMultipartUpload.actionKind?.tag).toBe("worker.version.upload_config");
    expect(firstMultipartUpload.escalationReason).toMatch(/initial version for a 0-version Worker/);

    // Immediate deploy on modern createWorkerVersion escalates to await-decision with worker.resource.version.deploy
    const immediateDeploy = cfPolicyResolver.evaluateCompiledOperationPolicy(createVersionOp!, {
      keep_bindings: true,
      bindings_inherit: "strict",
      keep_assets: true,
      liveBindingsKnown: true,
      removedInheritedBindingCount: 0,
      liveAssetsKnown: true,
      liveRuntimeKnown: true,
      runtimeChangedKeys: [],
      runtimeClearedKeys: [],
      previewsEnabledKnown: true,
      previewsEnabled: false,
      deploy: true,
    });
    expect(immediateDeploy.autoApprovable).toBe(false);
    expect(immediateDeploy.delivery).toBe("await-decision");
    expect(immediateDeploy.actionKind?.tag).toBe("worker.resource.version.deploy");

    // Pass 55 Finding 1: `_headers` / `_redirects` modules escalate uploadVersion to worker.version.upload_config
    const baseUploadPayload = {
      isZeroVersion: false,
      keep_bindings: true,
      bindings_inherit: "strict",
      liveBindingsKnown: true,

      removedInheritedBindingCount: 0,
      liveAssetsKnown: true,
      hasLiveAssets: false,
      liveRuntimeKnown: true,
      runtimeChangedKeys: [],
      runtimeClearedKeys: [],
      previewsEnabledKnown: true,
      previewsEnabled: false,
      displacesDeployableVersion: false,
      displacesRetentionVersion: false,
    };
    const codeOnlyP55 = cfPolicyResolver.evaluateCompiledOperationPolicy(uploadOp!, { ...baseUploadPayload, modules: [{ name: "index.js" }] });
    expect(codeOnlyP55.autoApprovable).toBe(true);
    expect(codeOnlyP55.actionKind?.tag).toBe("worker.version.upload");

    for (const [modName, expectedToken] of [["_headers", "_headers"], ["_redirects", "_redirects"]] as const) {
      const cfgUpload = cfPolicyResolver.evaluateCompiledOperationPolicy(uploadOp!, { ...baseUploadPayload, modules: [{ name: "index.js", contentType: "application/javascript+module" }, { name: modName, contentType: "text/plain" }] });
      expect(cfgUpload.autoApprovable).toBe(false);
      expect(cfgUpload.actionKind?.tag).toBe("worker.version.upload_config");
      expect(cfgUpload.escalationReason).toContain(expectedToken);
    }
    for (const mod of [{ name: "assets/_headers", contentType: "text/plain" }, { name: "assets/_redirects", contentType: "text/plain" }, { name: "_headers", contentType: "application/octet-stream" }]) {
      const nonRuleUpload = cfPolicyResolver.evaluateCompiledOperationPolicy(uploadOp!, { ...baseUploadPayload, modules: [{ name: "index.js", contentType: "application/javascript+module" }, mod] });
      expect(nonRuleUpload.autoApprovable).toBe(true);
      expect(nonRuleUpload.actionKind?.tag).toBe("worker.version.upload");
    }

    // Pass 88 Finding 1: static-asset Workers require manual approval on code-only upload because keep_assets does not preserve _headers/_redirects modules
    const assetsWorkerUpload = cfPolicyResolver.evaluateCompiledOperationPolicy(uploadOp!, {
      ...baseUploadPayload,
      keep_assets: true,
      hasLiveAssets: true,
      modules: [{ name: "index.js" }],
    });
    expect(assetsWorkerUpload.autoApprovable).toBe(false);
    expect(assetsWorkerUpload.actionKind?.tag).toBe("worker.version.upload_config");
    expect(assetsWorkerUpload.escalationReason).toMatch(/_headers\/_redirects/i);
    const { hasLiveAssets: _omitHasLiveAssets, ...unknownAssetsFlagPayload } = baseUploadPayload;
    const unknownAssetsFlagUpload = cfPolicyResolver.evaluateCompiledOperationPolicy(uploadOp!, {
      ...unknownAssetsFlagPayload,
      keep_assets: true,
      modules: [{ name: "index.js" }],
    });
    expect(unknownAssetsFlagUpload.autoApprovable).toBe(false);
    expect(unknownAssetsFlagUpload.actionKind?.tag).toBe("worker.version.upload_config");

    // Pass 57 Finding 1: displacing the oldest deployable version out of the 100-version rollback window escalates to manual approval
    const displacedUpload = cfPolicyResolver.evaluateCompiledOperationPolicy(uploadOp!, { ...baseUploadPayload, displacesDeployableVersion: true });
    expect(displacedUpload.autoApprovable).toBe(false);
    expect(displacedUpload.actionKind?.tag).toBe("worker.version.upload_config");
    expect(displacedUpload.policyHints.effect).toBe("destructive");
    expect(displacedUpload.escalationReason).toMatch(/100-version rollback window/);
    const { displacesDeployableVersion: _omitDisplaces, ...unknownDisplacesPayload } = baseUploadPayload;
    const unknownDisplacesUpload = cfPolicyResolver.evaluateCompiledOperationPolicy(uploadOp!, unknownDisplacesPayload);
    expect(unknownDisplacesUpload.autoApprovable).toBe(false);
    expect(unknownDisplacesUpload.actionKind?.tag).toBe("worker.version.upload_config");
    expect(unknownDisplacesUpload.policyHints.effect).toBe("destructive");
    expect(unknownDisplacesUpload.escalationReason).toMatch(/cannot verify whether upload ages out/);
    // Retention-only displacement (non-deployable 100th version) and unknown retention both escalate to manual approval
    const retentionOnlyUpload = cfPolicyResolver.evaluateCompiledOperationPolicy(uploadOp!, { ...baseUploadPayload, displacesRetentionVersion: true });
    expect(retentionOnlyUpload.autoApprovable).toBe(false);
    expect(retentionOnlyUpload.actionKind?.tag).toBe("worker.version.upload_config");
    expect(retentionOnlyUpload.policyHints.effect).toBe("destructive");
    expect(retentionOnlyUpload.escalationReason).toMatch(/100-version retention window/);
    const { displacesRetentionVersion: _omitRetention, ...unknownRetentionPayload } = baseUploadPayload;
    const unknownRetentionUpload = cfPolicyResolver.evaluateCompiledOperationPolicy(uploadOp!, unknownRetentionPayload);
    expect(unknownRetentionUpload.autoApprovable).toBe(false);
    expect(unknownRetentionUpload.actionKind?.tag).toBe("worker.version.upload_config");
    expect(unknownRetentionUpload.policyHints.effect).toBe("destructive");
    expect(unknownRetentionUpload.escalationReason).toMatch(/cannot verify whether upload ages out a version in the 100-version retention window/);

    // Enabling cache_options discloses account-level cloudflare.app zone provisioning in escalationReason
    const cacheZoneUpload = cfPolicyResolver.evaluateCompiledOperationPolicy(uploadOp!, {
      ...baseUploadPayload,
      settings: { cache_options: { enabled: true } },
      runtimeChangedKeys: ["cache_options"],
    });
    expect(cacheZoneUpload.autoApprovable).toBe(false);
    expect(cacheZoneUpload.actionKind?.tag).toBe("worker.version.upload_config");
    expect(cacheZoneUpload.delivery).toBe("await-decision");
    expect(cacheZoneUpload.policyHints.blastRadius).toBe("account");
    expect(cacheZoneUpload.escalationReason).toMatch(/cloudflare\.app zone/);

    // worker-script-delete escalates force: true to worker.script.force_delete with account blastRadius
    const deleteOp = cfPolicyResolver.getCompiledOperation(
      "DELETE /accounts/{account_id}/workers/scripts/{script_name}",
    );
    expect(deleteOp).toBeDefined();
    const normalDelete = cfPolicyResolver.evaluateCompiledOperationPolicy(deleteOp!, { force: false });
    expect(normalDelete.actionKind?.tag).toBe("worker.script.delete");
    expect(normalDelete.delivery).toBe("await-decision");
    const forceDelete = cfPolicyResolver.evaluateCompiledOperationPolicy(deleteOp!, { force: true });
    expect(forceDelete.actionKind?.tag).toBe("worker.script.force_delete");
    expect(forceDelete.policyHints.blastRadius).toBe("account");
    expect(forceDelete.delivery).toBe("await-decision");

    // Both upload operations compile primary fullReplace against modern version GET and fallback against legacy /settings; package_dependencies is in managedFields (writable in both upload OpenAPI schemas)
    for (const op of [uploadOp!, createVersionOp!]) {
      expect(op.stateMapping?.fullReplace?.readOperation).toBe(
        "GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}",
      );
      expect(op.stateMapping?.fullReplaceProjection?.managedFields).toContain("package_dependencies");
      expect(op.stateMapping?.fullReplaceProjection?.droppedReadFields).toBeUndefined();
      expect(op.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual([
        "cache_options",
        "compatibility_date",
        "compatibility_flags",
        "limits",
        "placement",
        "usage_model",
      ]);
      expect(op.stateMapping?.fallbackFullReplace).toHaveLength(1);
      expect(op.stateMapping?.fallbackFullReplace?.[0]?.readOperation).toBe(
        "GET /accounts/{account_id}/workers/scripts/{script_name}/settings",
      );
      expect(op.stateMapping?.fallbackFullReplaceProjections).toHaveLength(1);
      expect(op.stateMapping?.fallbackFullReplaceProjections?.[0]?.autoCarryFields).toEqual([
        "cache_options",
        "compatibility_date",
        "compatibility_flags",
        "limits",
        "placement",
        "usage_model",
      ]);
      expect(op.stateMapping?.fallbackFullReplaceProjections?.[0]?.ignoredReadFields).toEqual([
        "exports_reconciliation",
        "logpush",
        "observability",
        "tags",
        "tail_consumers",
      ]);
    }
  });
});

