import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  compileWithForge,
  deriveOpenApiClientOperations,
  renderCompiledCatalogModule,
  validatePlatformClientOperations,
  type RawOpenApiDocument,
} from "../forge/policy-compiler";
import { defineGatekeeperPolicy, NON_IDEMPOTENT_WRITE_OUTCOME } from "../src/policy";
import {
  allowsEmptyResponseBody,
  buildOperationRouteMatchers,
  buildRoutePathMatchers,
  matchOperationRoute,
  sanitizeOperationPath,
  validateCompiledResponseResult,
} from "../src/policy-l1";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

function makeOpenApiDoc(): RawOpenApiDocument {
  return {
    openapi: "3.0.3",
    info: { title: "L1 Test API", version: "1.0.0" },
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
      "/accounts/{account_id}/items/{item_id}": {
        delete: {
          operationId: "items-delete",
          "x-forge-group-name": "Items",
          "x-fern-audiences": ["sdk"],
          parameters: [
            { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            { name: "item_id", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: { "200": { description: "ok" } },
        },
      },
      "/accounts/{account_id}/items/featured": {
        get: {
          operationId: "items-featured",
          "x-forge-group-name": "Items",
          "x-fern-audiences": ["sdk"],
          parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "ok" } },
        },
      },
      "/accounts/{account_id}/hidden": {
        get: {
          operationId: "items-hidden",
          "x-forge-hidden": true,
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
}

describe("gatekeeper-kit policy-l1 runtime", () => {
  it("keeps policy-l1 free of Node and Forge imports for workerd safety", () => {
    const src = readFileSync(resolve(TEST_DIR, "../src/policy-l1.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
    expect(src).not.toMatch(/from\s+["']@cloudflare\/forge/);
  });

  it("matches routes by static-segment specificity and sanitizes paths without echoing caller values", () => {
    const pathMatchers = buildRoutePathMatchers([
      "/accounts/{account_id}/items/{item_id}",
      "/accounts/{account_id}/items/featured",
    ]);
    expect(
      sanitizeOperationPath(
        pathMatchers,
        "https://api.example.com/client/v4/accounts/secret-acct/items/featured?token=abc#frag",
        { stripBasePathPrefix: /^\/client\/v4(?=\/|$)/ },
      ),
    ).toBe("/accounts/{account_id}/items/featured");

    expect(
      sanitizeOperationPath(
        pathMatchers,
        "/client/v4/accounts/secret-acct/items/secret-item",
        { stripBasePathPrefix: /^\/client\/v4(?=\/|$)/ },
      ),
    ).toBe("/accounts/{account_id}/items/{item_id}");

    expect(
      sanitizeOperationPath(pathMatchers, "/accounts/secret-acct/unknown/secret", {
        fallbackPath: "/unrecognized-api-path",
      }),
    ).toBe("/unrecognized-api-path");
  });

  it("matches both compiled operations and compiled platformOperations", () => {
    const compiled = compileWithForge(
      makeOpenApiDoc(),
      defineGatekeeperPolicy({
        overlay: "test-l1-match",
        platformClientOperations: [
          {
            key: "GET /accounts",
            responseShape: {
              resultPresence: "optional",
              resultShape: { kind: "array" },
            },
          },
        ],
        slices: {
          items: { title: "Items", boundParams: ["account_id"], observerStrategy: "account-probe" },
        },
        operations: {
          "GET /accounts/{account_id}/items": {
            family: "Items",
            slice: "items",
            methodName: "listItems",
            semantics: { access: "read", dataExposure: "metadata" },
            responseShape: {
              resultPresence: "required",
              resultShape: { kind: "array" },
            },
          },
          "DELETE /accounts/{account_id}/items/{item_id}": {
            family: "Items",
            slice: "items",
            methodName: "deleteItem",
            semantics: { access: "write", dataExposure: "none" },
            actionKind: { tag: "items.delete", label: "Delete Item" },
            delivery: "await-decision",
            risk: {
              effect: "destructive",
              reversibility: "irreversible",
              blastRadius: "item",
              costImpact: "none",
              permissionChange: false,
              dataExposure: "none",
            },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            responseShape: {
              allowEmptyBody: true,
              resultPresence: "null-or-absent",
            },
          },
        },
      }),
      { forgePackageVersion: "0.4.0-test", allowedFernAudiences: ["sdk"] },
    );

    const matchers = buildOperationRouteMatchers(compiled);
    const platformMatch = matchOperationRoute(matchers, "GET", "/client/v4/accounts", {
      stripBasePathPrefix: /^\/client\/v4(?=\/|$)/,
    });
    expect(platformMatch?.key).toBe("GET /accounts");
    expect(platformMatch?.isPlatform).toBe(true);
    expect(platformMatch?.responseShape?.resultPresence).toBe("optional");

    const delMatch = matchOperationRoute(matchers, "DELETE", "/accounts/acct-1/items/item-9");
    expect(delMatch?.key).toBe("DELETE /accounts/{account_id}/items/{item_id}");
    expect(allowsEmptyResponseBody(delMatch?.responseShape)).toBe(true);
    expect(allowsEmptyResponseBody(platformMatch?.responseShape)).toBe(false);

    const rendered = renderCompiledCatalogModule(compiled, {
      platformOperationsExportName: "TEST_PLATFORM_OPERATIONS",
    });
    expect(rendered).toContain("export const TEST_PLATFORM_OPERATIONS");
    expect(rendered).toContain('"GET /accounts"');
  });

  it("validates compiled response shapes across presence modes, field types, and regex fieldPatterns", () => {
    expect(
      validateCompiledResponseResult({ resultPresence: "null-or-absent" }, false, undefined),
    ).toEqual({ ok: true });
    expect(
      validateCompiledResponseResult({ resultPresence: "null-or-absent" }, true, null),
    ).toEqual({ ok: true });
    expect(
      validateCompiledResponseResult({ resultPresence: "null-or-absent" }, true, { bogus: true }),
    ).toEqual({ ok: false, reason: "unexpected_result" });

    expect(
      validateCompiledResponseResult(
        {
          resultPresence: "optional",
          resultShape: { kind: "array" },
          invalidEvent: "api.invalid_collection",
          invalidLogMessage: "Collection must be an array",
        },
        false,
        undefined,
      ),
    ).toEqual({ ok: true });
    expect(
      validateCompiledResponseResult(
        {
          resultPresence: "optional",
          resultShape: { kind: "array" },
          invalidEvent: "api.invalid_collection",
          invalidLogMessage: "Collection must be an array",
        },
        true,
        null,
      ),
    ).toEqual({ ok: false, reason: "missing_result" });
    expect(
      validateCompiledResponseResult(
        {
          resultPresence: "optional",
          resultShape: { kind: "array" },
          invalidEvent: "api.invalid_collection",
          invalidLogMessage: "Collection must be an array",
        },
        true,
        { not: "array" },
      ),
    ).toEqual({
      ok: false,
      reason: "invalid_result_shape",
      event: "api.invalid_collection",
      message: "Collection must be an array",
    });

    const idShape = {
      resultPresence: "required" as const,
      resultShape: {
        kind: "object" as const,
        requiredFields: ["id"],
        fieldTypes: { enabled: "boolean" as const, count: "number" as const },
        fieldPatterns: { id: "^[a-z0-9-]{4,16}$" },
      },
    };
    expect(
      validateCompiledResponseResult(idShape, true, { id: "item-123", enabled: true, count: 2 }),
    ).toEqual({ ok: true });
    expect(
      validateCompiledResponseResult(idShape, true, { id: "BAD!", enabled: true, count: 2 }).ok,
    ).toBe(false);
    expect(
      validateCompiledResponseResult(idShape, true, { id: "item-123", enabled: "yes", count: 2 }).ok,
    ).toBe(false);
  });

  it("derives OpenAPI client allowlists and enforces platformClientOperations invariants", () => {
    const doc = makeOpenApiDoc();
    const policy = defineGatekeeperPolicy({
      overlay: "test-openapi-derive",
      platformClientOperations: ["GET /accounts"],
      slices: {
        items: { title: "Items", boundParams: ["accountId"], observerStrategy: "account-probe" },
      },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "listItems",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "createItem",
          openapiClient: false,
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "items.create", label: "Create Item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          autoApprovable: false,
        },
      },
    });

    const derived = deriveOpenApiClientOperations(doc, policy, { allowedFernAudiences: ["sdk"] });
    expect(derived).toEqual([
      { operationId: "accounts-list", method: "GET", path: "/accounts" },
      { operationId: "items-list", method: "GET", path: "/accounts/{account_id}/items" },
    ]);

    expect(() =>
      validatePlatformClientOperations(
        doc,
        { ...policy, platformClientOperations: ["POST /accounts/{account_id}/items"] },
        { allowedFernAudiences: ["sdk"] },
      ),
    ).toThrow(/read-only GET/);

    expect(() =>
      validatePlatformClientOperations(
        doc,
        { ...policy, platformClientOperations: ["GET /accounts/{account_id}/items"] },
        { allowedFernAudiences: ["sdk"] },
      ),
    ).toThrow(/already declared in operations/);

    expect(() =>
      validatePlatformClientOperations(
        doc,
        { ...policy, platformClientOperations: ["GET /accounts/{account_id}/hidden"] },
        { allowedFernAudiences: ["sdk"] },
      ),
    ).toThrow(/x-forge-hidden/);

    expect(() =>
      validatePlatformClientOperations(
        doc,
        { ...policy, platformClientOperations: ["GET /accounts/{account_id}/terraform-only"] },
        { allowedFernAudiences: ["sdk"] },
      ),
    ).toThrow(/disallowed x-fern-audiences/);

    const refDoc = {
      ...doc,
      components: {
        pathItems: {
          AccountRead: {
            get: { operationId: "accounts-get-ref", responses: { "200": { description: "ok" } } },
          },
        },
      },
      paths: {
        ...doc.paths,
        "/accounts/{account_id}/ref-account": {
          $ref: "#/components/pathItems/AccountRead",
        },
      },
    };
    const refDerived = deriveOpenApiClientOperations(refDoc, {
      ...policy,
      platformClientOperations: ["GET /accounts/{account_id}/ref-account"],
    });
    expect(refDerived.some((e) => e.operationId === "accounts-get-ref")).toBe(true);
  });
});

