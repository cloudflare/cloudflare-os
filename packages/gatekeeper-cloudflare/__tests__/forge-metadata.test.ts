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
} from "../scripts/forge-compiler.ts";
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
  evaluateCompiledOperationPolicy,
  resolveActionPolicy,
  resolveActionPolicyHints,
} from "../src/metadata/evaluators.js";
import {
  NON_IDEMPOTENT_WRITE_OUTCOME,
  POLICY_TODO,
  defineGatekeeperPolicy,
  escalatePolicyHints,
  evaluateOperationPolicy,
  type GatekeeperOverlayDocument,
  type MetadataActionKind,
  satisfiesDualScopeOAuth,
} from "../src/metadata/overlay-policy.js";
import {
  CLOUDFLARE_SLICE_REMEDIATION,
  buildSafeDashboardUrl,
  classifyCloudflareUpstreamError,
  getCloudflareSliceRemediation,
  parseRateLimitResetSeconds,
  parseRetryAfterSeconds,
} from "../src/metadata/remediation.js";
import { computeGrantedResourcePatterns } from "../src/resource-lifecycle.js";
import {
  ACCOUNT_PATH_PARAMS,
  DEFAULT_ITEM_SETTINGS_PATH,
  DEFAULT_ITEM_UPLOAD_PATH,
  makeTestReadOp,
  makeTestSlice,
  makeTestWriteOp,
  TEST_FORGE_COMPILE_OPTIONS,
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
    expect(FORGE_PROVENANCE.forgePackage).toMatch(/^@cloudflare\/forge@/);
    expect(FORGE_PROVENANCE.openApiUrl).toBe(PINNED_OPENAPI_URL);
    expect(FORGE_PROVENANCE.openApiSha256).toBe(PINNED_OPENAPI_SHA256);
    expect(FORGE_PROVENANCE.overlaySha256).toMatch(/^[a-f0-9]{64}$/);
    expect(FORGE_PROVENANCE.totalForgeMethods).toBeGreaterThan(3000);
    expect(FORGE_PROVENANCE.totalConfirmationMethods).toBeGreaterThan(0);
    expect(FORGE_PROVENANCE.totalHiddenMethods).toBeGreaterThan(0);
    expect(FORGE_PROVENANCE.compiledSlices).toBe(3);
    expect(FORGE_PROVENANCE.overlaidOperations).toBe(23);
    expect(FORGE_PROVENANCE.compiledActions).toBe(10);

    const expectedSlices = ["account-observability", "worker-observability", "worker-script"];
    expect(Object.keys(CF_SLICES).toSorted()).toEqual(expectedSlices.toSorted());

    for (const op of Object.values(CF_OPERATIONS)) {
      expect(op.forgeGroup.length).toBeGreaterThan(0);
      expect(op.forgeMethod.length).toBeGreaterThan(0);
    }

    const getScriptContentOp =
      CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}"];
    expect(getScriptContentOp?.dataExposure).toBe("content");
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
      "worker.version.upload": {
        autoApprovable: true,
        delivery: "continue-with-simulation",
        forgeConfirm: false,
      },
      "worker.deployment.deploy": {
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
      const action = CF_ACTIONS[tag];
      const resolved = resolveActionPolicy(tag);
      expect(action).toBeDefined();
      expect(resolved.kind.tag).toBe(tag);
      expect(resolved.autoApprovable).toBe(expected.autoApprovable);
      expect(resolved.delivery).toBe(expected.delivery);
      expect(action.forgeRequiresConfirmation).toBe(expected.forgeConfirm);
      if (expected.forgeConfirm) {
        expect(action.forgeConfirmationText).toBeTruthy();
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
          executionOutcome: {
            claimBeforeApply: true,
            retryableHttpStatuses: [401, 429],
            outcomeUnknownHttpStatuses: [408],
            retry5xx: false,
            unknownOnPostDispatchTransportError: true,
            preDispatchRetryableStatuses: [401, 408, 429],
            timeoutMs: 30000,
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
            preDispatchRetryableStatuses: [401, 408, 429],
            timeoutMs: 30000,
          },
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
    } finally {
      globalThis.fetch = origFetch;
    }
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
      expect(limitErr.observerIndeterminate).toBe(false);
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
      expect(postBlank.policy.executionOutcome).toEqual(NON_IDEMPOTENT_WRITE_OUTCOME);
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
      expect(isOperationAllowedForGatekeeperAudience({})).toBe(true);
      expect(isOperationAllowedForGatekeeperAudience({ "x-fern-audiences": [] })).toBe(true);
      expect(isOperationAllowedForGatekeeperAudience({ "x-fern-audiences": ["sdk"] })).toBe(true);
      expect(isOperationAllowedForGatekeeperAudience({ "x-fern-audiences": ["terraform"] })).toBe(false);
      expect(isOperationAllowedForGatekeeperAudience({ "x-fern-audiences": ["terraform", "sdk"] })).toBe(true);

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
              "x-forge-group-name": "zero_trust.access.applications",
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

      // 3. Dual-scoped account_or_zone route repaired: operationId synthesized, unhidden, parameter renamed
      const aozPath = prepared.paths?.["/{account_or_zone}/{account_or_zone_id}/access/apps"] as Record<string, unknown>;
      expect((aozPath.parameters as Array<{ name: string }>)[1]?.name).toBe("account_or_zone_id");
      const aozGet = aozPath.get as Record<string, unknown>;
      expect(aozGet.operationId).toBe("get:/{account_or_zone}/{account_or_zone_id}/access/apps");
      expect(aozGet["x-forge-hidden"]).toBe(false);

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
      expect(() => compileWithForge(doc, tfOverlay)).toThrow(/non-SDK x-fern-audiences/);
      expect(() =>
        scaffoldPolicyBlanks(doc, ["GET /accounts/{account_id}/terraform-only"]),
      ).toThrow(/non-SDK x-fern-audiences/);
      expect(() =>
        deriveOpenApiClientOperations(doc, {
          overlay: "1.0.0",
          platformClientOperations: ["GET /accounts/{account_id}/terraform-only"],
          slices: { items: makeTestSlice("items") },
          operations: {},
        }),
      ).toThrow(/non-SDK x-fern-audiences/);
    });

    it("derives OpenAPI client allowlist directly from policy.config.ts and validates platformClientOperations", () => {
      const accountParam = [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }];
      const doc: RawOpenApiDocument = {
        openapi: "3.0.3",
        info: { title: "Allowlist Test", version: "1.0.0" },
        paths: {
          "/accounts": {
            get: { operationId: "accounts-list", responses: { "200": { description: "ok" } } },
          },
          "/accounts/{account_id}/items": {
            get: { operationId: "items-list", parameters: accountParam, responses: { "200": { description: "ok" } } },
            post: { operationId: "items-create", parameters: accountParam, responses: { "200": { description: "ok" } } },
          },
          "/accounts/{account_id}/hidden-op": {
            get: {
              operationId: "items-hidden",
              "x-forge-hidden": true,
              parameters: accountParam,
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
          "GET /accounts/{account_id}/items": makeTestReadOp({ slice: "items", methodName: "listItems" }),
          "POST /accounts/{account_id}/items": makeTestWriteOp({
            slice: "items",
            methodName: "createItem",
            openapiClient: false,
            actionKind: { tag: "items.create", label: "Create item" },
          }),
          "GET /accounts/{account_id}/hidden-op": makeTestReadOp({
            slice: "items",
            methodName: "getHidden",
            quirks: { allowHidden: true },
          }),
        },
      };

      const derived = deriveOpenApiClientOperations(doc, overlay);
      expect(derived).toEqual([
        { operationId: "accounts-list", method: "GET", path: "/accounts" },
        { operationId: "items-hidden", method: "GET", path: "/accounts/{account_id}/hidden-op", hidden: true },
        { operationId: "items-list", method: "GET", path: "/accounts/{account_id}/items" },
      ]);

      // Rejects non-GET entries in platformClientOperations (POST, HEAD, OPTIONS)
      for (const op of ["POST /accounts/{account_id}/items", "HEAD /accounts/{account_id}/items"]) {
        expect(() => deriveOpenApiClientOperations(doc, { ...overlay, platformClientOperations: [op] })).toThrow(
          /must be a read-only HTTP method/,
        );
      }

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
          platformClientOperations: ["GET /accounts/{account_id}/missing"],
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

      // Parent x-forge-hidden: true cannot be bypassed by a non-hidden alias in x-forge-aliases
      const docWithHiddenAliasedOp: RawOpenApiDocument = {
        ...doc,
        paths: {
          ...doc.paths,
          "/accounts/{account_id}/hidden-aliased-op": {
            get: {
              operationId: "hiddenAliasedOp",
              "x-forge-hidden": true,
              "x-forge-aliases": [{ operationId: "visibleAlias" }],
              "x-forge-oauth-scopes": ["account:read"],
              responses: { "200": { description: "ok" } },
            },
          },
        },
      };
      expect(() =>
        deriveOpenApiClientOperations(docWithHiddenAliasedOp, {
          ...overlay,
          platformClientOperations: ["GET /accounts/{account_id}/hidden-aliased-op"],
          operations: opsWithoutHidden,
        }),
      ).toThrow(/x-forge-hidden/);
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
            "/accounts/{account_id}/a": {
              get: { operationId: dupOpId, responses: { "200": { description: "ok" } } },
            },
            "/accounts/{account_id}/b": {
              get: { operationId: dupOpId, responses: { "200": { description: "ok" } } },
            },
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
            "/accounts/{account_id}/a": {
              get: { operationId: "opA", responses: { "200": { description: "ok" } } },
            },
            "/accounts/{account_id}/b": {
              get: { operationId: "opB", responses: { "200": { description: "ok" } } },
            },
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
      expect(calls).toHaveLength(2);
      expect(calls[1]!.stdio).toBe("pipe");
      expect(remoteChildErr).toContain("configured OpenAPI URL");
      expect(remoteChildErr).not.toContain("CHILD_STDERR_UNTRUSTED_CANARY");
      expect(remoteChildErr).not.toContain("secret-tok");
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

    const makeSingleOpOverlay = (
      executionOutcome: GatekeeperOverlayDocument["operations"][string]["executionOutcome"],
    ): GatekeeperOverlayDocument => ({
      ...overlay,
      overlay: "outcome-contract-check",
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

    // Reject policies that can report ActionOutcomeUnknownError without claimBeforeApply=true.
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
          timeoutMs: 30000,
        }),
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/can report ActionOutcomeUnknownError and must set claimBeforeApply=true/);

    // Reject 2xx and non-idempotent 3xx statuses in retryableHttpStatuses.
    for (const [statuses, pattern] of [
      [[200, 429], /retryableHttpStatuses cannot include 2xx status 200/],
      [[303, 429], /retryableHttpStatuses cannot include 3xx status\(es\) \[303\] unless idempotent=true/],
    ] as const) {
      expect(() =>
        compileWithForge(
          openApi,
          makeSingleOpOverlay({
            claimBeforeApply: true,
            retry5xx: false,
            retryableHttpStatuses: [...statuses],
            outcomeUnknownHttpStatuses: [408],
            unknownOnPostDispatchTransportError: true,
            preDispatchRetryableStatuses: [401, 408, 429],
            timeoutMs: 30000,
          }),
          TEST_FORGE_COMPILE_OPTIONS,
        ),
      ).toThrow(pattern);
    }

    // Reject post-dispatch retries unless idempotent=true.
    expect(() =>
      compileWithForge(
        openApi,
        makeSingleOpOverlay({
          claimBeforeApply: false,
          retry5xx: true,
          retryableHttpStatuses: [429],
          outcomeUnknownHttpStatuses: [],
          unknownOnPostDispatchTransportError: false,
          preDispatchRetryableStatuses: [401, 408, 429],
          timeoutMs: 30000,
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
          timeoutMs: 30000,
        }),
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/cannot set unknownOnPostDispatchTransportError=false unless idempotent=true/);

    expect(() =>
      compileWithForge(
        openApi,
        makeSingleOpOverlay({
          claimBeforeApply: true,
          retry5xx: false,
          retryableHttpStatuses: [408, 429],
          outcomeUnknownHttpStatuses: [],
          unknownOnPostDispatchTransportError: true,
          preDispatchRetryableStatuses: [401, 408, 429],
          timeoutMs: 30000,
        }),
        TEST_FORGE_COMPILE_OPTIONS,
      ),
    ).toThrow(/cannot include 408 in retryableHttpStatuses unless idempotent=true/);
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

  it("declares fail-closed executionOutcome on dynamic telemetry query and classifies 408 accordingly", () => {
    const telemetryQueryOp = CF_OPERATIONS["POST /accounts/{account_id}/workers/observability/telemetry/query"];
    expect(telemetryQueryOp?.executionOutcome?.claimBeforeApply).toBe(true);
    expect(telemetryQueryOp?.executionOutcome?.outcomeUnknownHttpStatuses).toContain(408);
    expect(telemetryQueryOp?.executionOutcome?.unknownOnPostDispatchTransportError).toBe(true);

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
            filesSweepGraceMs: 60_000,
            maxPartPreviewBytes: 512,
            maxTotalPreviewBytes: 1024,
            maxDescriptionBytes: 2048,
            storageStrategy: "action-file-store",
          },
        }) as never,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/declares blobTransport\.direction="upload" but requires direction="download"/);

    // Multipart 2xx response whose blobTransport.mediaTypes omits multipart/form-data must fail closed.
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
});
