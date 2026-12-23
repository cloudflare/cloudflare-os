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
import {
  defineGatekeeperPolicy,
  NON_IDEMPOTENT_WRITE_OUTCOME,
  type CompiledFullReplaceProjection,
} from "../src/policy";
import {
  allowsEmptyResponseBody,
  buildOperationRouteMatchers,
  buildRoutePathMatchers,
  canonicalizeJsonValue,
  extractFullReplaceSettings,
  matchOperationRoute,
  normalizeFullReplaceFieldValue,
  projectFullReplaceSettings,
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

  it("extracts, normalizes, and projects full-replace settings including isSetArray, mergeable subkeys, and fail-closed validation", () => {
    const spec = {
      autoCarryFields: ["compatibility_date", "compatibility_flags", "limits", "placement", "usage_model"],
      managedFields: ["bindings", "main_module"],
      ignoredReadFields: ["created_on"],
      unreadableWriteFields: ["migrations"],
      fieldRules: {
        compatibility_date: { omitEmptyString: true },
        compatibility_flags: { isSetArray: true },
        limits: { allowedSubkeys: ["cpu_ms"], omitEmptyObject: true },
        placement: { allowedSubkeys: ["mode", "region"], requiredSubkeys: ["mode"], omitEmptyObject: true },
        usage_model: { omitEmptyString: true },
      },
    } as const;

    expect(normalizeFullReplaceFieldValue(["b", "a", "b", 123], spec.fieldRules.compatibility_flags)).toEqual([
      "a",
      "b",
      123,
    ]);
    expect(
      normalizeFullReplaceFieldValue(
        [{ b: 1, a: 2 }, { a: 2, b: 1 }, { a: 1 }],
        spec.fieldRules.compatibility_flags,
      ),
    ).toEqual([{ a: 1 }, { a: 2, b: 1 }]);
    expect(normalizeFullReplaceFieldValue({ mode: "smart", extra: 1 }, spec.fieldRules.placement)).toEqual({
      mode: "smart",
    });
    expect(normalizeFullReplaceFieldValue({ region: "enam" }, spec.fieldRules.placement)).toBeUndefined();

    const extracted = extractFullReplaceSettings(
      {
        compatibility_date: "2026-01-01",
        compatibility_flags: ["nodejs_compat", "streams", "nodejs_compat"],
        limits: { cpu_ms: 50, unknown_limit: 99 },
        created_on: "2026-01-01T00:00:00Z",
        bindings: [{ name: "KV" }],
        extra_live_field: true,
      },
      spec,
    );
    expect(extracted.settings).toEqual({
      compatibility_date: "2026-01-01",
      compatibility_flags: ["nodejs_compat", "streams"],
      limits: { cpu_ms: 50 },
    });
    expect(extracted.unmodeledKeys).toEqual(["extra_live_field", "limits.unknown_limit"]);

    // Echoing reordered/duplicated set array reports no changes
    const echoed = projectFullReplaceSettings({
      liveRaw: { compatibility_flags: ["b", "a"], limits: { cpu_ms: 50 } },
      overrides: { compatibility_flags: ["a", "b", "a"], limits: { cpu_ms: 50 } },
      spec,
      mergeableKeys: new Set(["limits"]),
    });
    expect(echoed.changedKeys).toEqual([]);
    expect(echoed.clearedKeys).toEqual([]);

    // Explicit null clear + mergeable subkey clear + set-array clear
    const cleared = projectFullReplaceSettings({
      liveRaw: {
        compatibility_flags: ["nodejs_compat"],
        limits: { cpu_ms: 50 },
        usage_model: "standard",
      },
      overrides: {
        compatibility_flags: [],
        limits: { cpu_ms: null },
        usage_model: null,
      },
      spec,
      mergeableKeys: new Set(["limits"]),
    });
    expect(cleared.changedKeys).toEqual(["compatibility_flags", "limits", "usage_model"]);
    expect(cleared.clearedKeys).toEqual(["compatibility_flags", "limits", "usage_model"]);
    expect(cleared.outgoing).toEqual({ compatibility_flags: [] });

    // Unknown subkey throws fail-closed
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: {},
        overrides: { limits: { cpu_ms: 50, bogus: 1 } },
        spec,
      }),
    ).toThrow(/does not allow subkey "bogus"/);

    // Missing requiredSubkeys throws fail-closed
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: {},
        overrides: { placement: { region: "enam" } },
        spec,
      }),
    ).toThrow(/requires "mode"/);

    // Pass 4 Finding 2: non-empty live values dropped by normalization (e.g. missing requiredSubkeys)
    // must be recorded in unmodeledKeys / unmodeledDroppedKeys rather than silently discarded.
    const partialPlacementSpec = {
      autoCarryFields: ["placement", "usage_model", "limits"],
      managedFields: [],
      ignoredReadFields: [],
      unreadableWriteFields: [],
      fieldRules: {
        placement: { allowedSubkeys: ["mode", "region"], requiredSubkeys: ["mode"], omitEmptyObject: true },
        usage_model: { omitEmptyString: true },
        limits: { allowedSubkeys: ["cpu_ms"], omitEmptyObject: true },
      },
    } as const;
    const droppedLive = projectFullReplaceSettings({
      liveRaw: { placement: { region: "enam" } },
      overrides: {},
      spec: partialPlacementSpec,
    });
    expect(droppedLive.outgoing).toEqual({});
    expect(droppedLive.unmodeledDroppedKeys).toEqual(["placement"]);

    // Explicit droppedReadFields takes precedence over extraIgnoredFields
    const droppedSpec = {
      ...partialPlacementSpec,
      droppedReadFields: ["legacy_drop"],
    } as const;
    const droppedExtracted = extractFullReplaceSettings(
      { legacy_drop: { enabled: true }, other_ignored: "ok", usage_model: "standard" },
      droppedSpec,
      new Set(["legacy_drop", "other_ignored"]),
    );
    expect(droppedExtracted.settings).toEqual({ usage_model: "standard" });
    expect(droppedExtracted.unmodeledKeys).toEqual(["legacy_drop"]);
    const droppedProjected = projectFullReplaceSettings({
      liveRaw: { legacy_drop: { enabled: true }, other_ignored: "ok", usage_model: "standard" },
      overrides: {},
      spec: droppedSpec,
      extraIgnoredFields: new Set(["legacy_drop", "other_ignored"]),
    });
    expect(droppedProjected.unmodeledDroppedKeys).toEqual(["legacy_drop"]);
    expect(droppedProjected.outgoing).toEqual({ usage_model: "standard" });

    // Non-empty live object with only disallowed subkeys already records subkey-level unmodeledKeys
    // and must not duplicate the parent key.
    const unknownSubkeyLive = projectFullReplaceSettings({
      liveRaw: { placement: { count: 4 } },
      overrides: {},
      spec: partialPlacementSpec,
    });
    expect(unknownSubkeyLive.outgoing).toEqual({});
    expect(unknownSubkeyLive.unmodeledDroppedKeys).toEqual(["placement.count"]);

    // Legitimately empty live values (omitEmptyString / omitEmptyObject) must NOT trigger unmodeledDroppedKeys
    const emptyLive = projectFullReplaceSettings({
      liveRaw: { usage_model: "", limits: {} },
      overrides: {},
      spec: partialPlacementSpec,
    });
    expect(emptyLive.outgoing).toEqual({});
    expect(emptyLive.unmodeledDroppedKeys).toEqual([]);

    // Pass 18 Finding 2: preserveNull and nullableSubkeys retain schema-valid nulls without dropping or flagging unmodeled
    const nullableSpec = {
      autoCarryFields: ["mode", "config"],
      managedFields: [],
      ignoredReadFields: [],
      unreadableWriteFields: [],
      fieldRules: {
        mode: { preserveNull: true },
        config: {
          allowedSubkeys: ["name", "tag"],
          requiredSubkeys: ["name"],
          nullableSubkeys: ["name"],
          omitEmptyObject: true,
        },
      },
    } as const;
    const nullLive = projectFullReplaceSettings({
      liveRaw: { mode: null, config: { name: null, tag: null } },
      overrides: {},
      spec: nullableSpec,
    });
    expect(nullLive.outgoing).toEqual({ mode: null, config: { name: null } });
    expect(nullLive.unmodeledDroppedKeys).toEqual([]);
    const nullClearTag = projectFullReplaceSettings({
      liveRaw: { mode: "a", config: { name: "x", tag: "y" } },
      overrides: { mode: null, config: { name: null, tag: null } },
      spec: nullableSpec,
      mergeableKeys: new Set(["config"]),
    });
    expect(nullClearTag.outgoing).toEqual({ mode: null, config: { name: null } });
    expect(nullClearTag.changedKeys).toEqual(["config", "mode"]);
    // `tag` (non-nullable subkey) was cleared on mergeable `config`, while `mode` (`preserveNull`) was NOT cleared
    expect(nullClearTag.clearedKeys).toEqual(["config"]);

    // Pass 19 Finding 2: preserveNullSubkeys + nonNullableSubkeys omits cleared non-nullable declared subkeys while preserving siblings and undeclared nulls
    const openSpec = {
      autoCarryFields: ["limits"],
      managedFields: [],
      ignoredReadFields: [],
      unreadableWriteFields: [],
      fieldRules: { limits: { preserveNullSubkeys: true, nonNullableSubkeys: ["cpu_ms", "subrequests"], omitEmptyObject: true } },
    } as const;
    const clearCpu = projectFullReplaceSettings({
      liveRaw: { limits: { cpu_ms: 50, subrequests: 100, extra: null } },
      overrides: { limits: { cpu_ms: null } },
      spec: openSpec,
      mergeableKeys: new Set(["limits"]),
    });
    expect(clearCpu.outgoing).toEqual({ limits: { extra: null, subrequests: 100 } });
    expect(clearCpu.changedKeys).toEqual(["limits"]);
    expect(clearCpu.clearedKeys).toEqual(["limits"]);
    expect(normalizeFullReplaceFieldValue({ cpu_ms: null, subrequests: 100, extra: null }, openSpec.fieldRules.limits)).toEqual({ extra: null, subrequests: 100 });

    // Pass 20 Finding 3: literal "__proto__" JSON keys are preserved as own data properties without dropping or mutating prototypes
    const protoSpec = {
      autoCarryFields: ["__proto__", "meta"],
      managedFields: [],
      ignoredReadFields: [],
      unreadableWriteFields: [],
      fieldRules: { meta: { preserveNullSubkeys: false, omitEmptyObject: true } },
    } as const;
    const liveWithProto = JSON.parse('{"__proto__":{"a":1},"meta":{"__proto__":{"nested":2},"ok":true}}') as Record<string, unknown>;
    const protoProjected = projectFullReplaceSettings({
      liveRaw: liveWithProto,
      overrides: {},
      spec: protoSpec,
      mergeableKeys: new Set(["meta"]),
    });
    expect(Object.hasOwn(protoProjected.liveSettings, "__proto__")).toBe(true);
    expect(Object.hasOwn(protoProjected.outgoing, "__proto__")).toBe(true);
    expect(JSON.stringify(protoProjected.outgoing)).toBe('{"__proto__":{"a":1},"meta":{"__proto__":{"nested":2},"ok":true}}');
    expect(protoProjected.changedKeys).toEqual([]);
    expect(protoProjected.clearedKeys).toEqual([]);

    // Pass 108 Finding 2: required fields reject null clears and empty-object clears unless schema-nullable
    const requiredSpec = {
      autoCarryFields: ["mode", "nullableMode", "config"],
      managedFields: [],
      ignoredReadFields: [],
      unreadableWriteFields: [],
      fieldRules: {
        mode: { required: true },
        nullableMode: { required: true, preserveNull: true },
        config: { required: true, allowedSubkeys: ["name", "tag"], requiredSubkeys: ["name"], omitEmptyObject: true },
      },
    } as const;
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { mode: "fast", nullableMode: "a", config: { name: "x" } },
        overrides: { mode: null },
        spec: requiredSpec,
      }),
    ).toThrow(/Runtime setting "mode" is required and cannot be cleared/);
    expect(
      projectFullReplaceSettings({
        liveRaw: { mode: "fast", nullableMode: "a", config: { name: "x" } },
        overrides: { nullableMode: null },
        spec: requiredSpec,
      }).outgoing,
    ).toEqual({ mode: "fast", nullableMode: null, config: { name: "x" } });
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { mode: "fast", nullableMode: "a", config: { name: "x" } },
        overrides: { config: {} },
        spec: requiredSpec,
      }),
    ).toThrow(/requires "name"/);
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { mode: "fast", nullableMode: "a", config: { name: "x" } },
        overrides: { config: null },
        spec: requiredSpec,
      }),
    ).toThrow(/Runtime setting "config" is required and cannot be cleared/);
    // Omitted required settings in final outgoing payload are rejected even when overrides do not touch them
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { nullableMode: "a", config: { name: "x" } },
        overrides: {},
        spec: requiredSpec,
      }),
    ).toThrow(/Runtime setting "mode" is required and cannot be omitted/);
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { mode: "fast", config: { name: "x" } },
        overrides: {},
        spec: requiredSpec,
      }),
    ).toThrow(/Runtime setting "nullableMode" is required and cannot be omitted/);
    expect(
      projectFullReplaceSettings({
        liveRaw: { mode: "fast", nullableMode: null, config: { name: "x" } },
        overrides: {},
        spec: requiredSpec,
      }).outgoing,
    ).toEqual({ mode: "fast", nullableMode: null, config: { name: "x" } });

    // Pass 114 Finding 2: override-only nullability fields preserve null on explicit overrides while stripping inherited live nulls
    const overrideNullSpec = {
      autoCarryFields: ["mode", "cfg", "openCfg"],
      managedFields: [],
      ignoredReadFields: [],
      unreadableWriteFields: [],
      fieldRules: {
        mode: { required: true, overridePreserveNull: true },
        cfg: { required: true, allowedSubkeys: ["mode", "tag"], requiredSubkeys: ["mode"], overrideNullableSubkeys: ["mode"] },
        openCfg: { preserveNullSubkeys: true, nonNullableSubkeys: ["mode", "tag"], overrideNonNullableSubkeys: ["tag"] },
      },
    } as const;
    expect(normalizeFullReplaceFieldValue({ mode: null, tag: "t" }, overrideNullSpec.fieldRules.cfg, false)).toBeUndefined();
    expect(normalizeFullReplaceFieldValue({ mode: null, tag: "t" }, overrideNullSpec.fieldRules.cfg, true)).toEqual({ mode: null, tag: "t" });
    expect(normalizeFullReplaceFieldValue({ mode: null, tag: null, extra: null }, overrideNullSpec.fieldRules.openCfg, false)).toEqual({ extra: null });
    expect(normalizeFullReplaceFieldValue({ mode: null, tag: null, extra: null }, overrideNullSpec.fieldRules.openCfg, true)).toEqual({ extra: null, mode: null });
    const overrideProjected = projectFullReplaceSettings({
      liveRaw: { mode: "fast", cfg: { mode: "a", tag: "t" }, openCfg: { mode: "b", tag: "t" } },
      overrides: { mode: null, cfg: { mode: null }, openCfg: { mode: null, tag: null, extra: null } },
      spec: overrideNullSpec,
      mergeableKeys: new Set(["cfg", "openCfg"]),
    });
    expect(overrideProjected.outgoing).toEqual({ mode: null, cfg: { mode: null, tag: "t" }, openCfg: { extra: null, mode: null } });
    expect(overrideProjected.clearedKeys).toEqual(["openCfg"]);
    expect(protoProjected.unmodeledDroppedKeys).toEqual([]);

    const protoOverride = JSON.parse('{"meta":{"__proto__":{"nested":3}}}') as Record<string, unknown>;
    const protoUpdated = projectFullReplaceSettings({
      liveRaw: liveWithProto,
      overrides: protoOverride,
      spec: protoSpec,
      mergeableKeys: new Set(["meta"]),
    });
    expect(Object.hasOwn(protoUpdated.outgoing["meta"] as Record<string, unknown>, "__proto__")).toBe(true);
    expect(JSON.stringify(protoUpdated.outgoing)).toBe('{"__proto__":{"a":1},"meta":{"__proto__":{"nested":3},"ok":true}}');
    expect(protoUpdated.changedKeys).toEqual(["meta"]);
    expect(protoUpdated.clearedKeys).toEqual([]);
    expect((Object.prototype as Record<string, unknown>)["nested"]).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>)["a"]).toBeUndefined();

    // Pass 54 Finding 2: without omitEmptyObject, explicit `{}` is preserved and explicit `{}` override is tracked as a change
    const keepEmptySpec = {
      autoCarryFields: ["limits"],
      managedFields: [],
      ignoredReadFields: [],
      unreadableWriteFields: [],
      fieldRules: { limits: { allowedSubkeys: ["cpu_ms", "subrequests"] } },
    } as const;
    const keptLiveEmpty = projectFullReplaceSettings({ liveRaw: { limits: {} }, overrides: {}, spec: keepEmptySpec });
    expect(keptLiveEmpty.outgoing).toEqual({ limits: {} });
    expect(keptLiveEmpty.changedKeys).toEqual([]);
    expect(keptLiveEmpty.clearedKeys).toEqual([]);

    const overrideToEmpty = projectFullReplaceSettings({
      liveRaw: { limits: { cpu_ms: 50 } },
      overrides: { limits: {} },
      spec: keepEmptySpec,
    });
    expect(overrideToEmpty.outgoing).toEqual({ limits: {} });
    expect(overrideToEmpty.changedKeys).toEqual(["limits"]);
    expect(overrideToEmpty.clearedKeys).toEqual([]);
  });

  it("intersects requiredSubkeys across every compatible branch including branches with no required keys", () => {
    const unionDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Branch Intersection API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items/{item_id}/settings": {
          get: {
            operationId: "item-settings-get",
            "x-forge-group-name": "Items",
            "x-fern-audiences": ["sdk"],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "item_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          properties: {
                            toggle: {
                              oneOf: [
                                {
                                  type: "object",
                                  properties: { enabled: { type: "boolean" } },
                                  additionalProperties: false,
                                },
                                {
                                  type: "object",
                                  properties: { mode: { type: "string" } },
                                  required: ["mode"],
                                  additionalProperties: false,
                                },
                              ],
                            },
                            shared: {
                              oneOf: [
                                {
                                  type: "object",
                                  properties: { mode: { type: "string" }, a: { type: "string" } },
                                  required: ["mode", "a"],
                                  additionalProperties: false,
                                },
                                {
                                  type: "object",
                                  properties: { mode: { type: "string" }, b: { type: "string" } },
                                  required: ["mode", "b"],
                                  additionalProperties: false,
                                },
                                { type: "null" },
                              ],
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
        "/accounts/{account_id}/items/{item_id}/versions": {
          post: {
            operationId: "item-versions-post",
            "x-forge-group-name": "Items",
            "x-fern-audiences": ["sdk"],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "item_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      toggle: {
                        oneOf: [
                          {
                            type: "object",
                            properties: { enabled: { type: "boolean" } },
                            additionalProperties: false,
                          },
                          {
                            type: "object",
                            properties: { mode: { type: "string" } },
                            required: ["mode"],
                            additionalProperties: false,
                          },
                        ],
                      },
                      shared: {
                        oneOf: [
                          {
                            type: "object",
                            properties: { mode: { type: "string" }, a: { type: "string" } },
                            required: ["mode", "a"],
                            additionalProperties: false,
                          },
                          {
                            type: "object",
                            properties: { mode: { type: "string" }, b: { type: "string" } },
                            required: ["mode", "b"],
                            additionalProperties: false,
                          },
                          { type: "null" },
                        ],
                      },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "test-branch-intersection",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id", "item_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/items/{item_id}/settings": {
          family: "Items",
          slice: "items",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/items/{item_id}/versions": {
          family: "Items",
          slice: "items",
          methodName: "uploadVersion",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "items.upload", label: "Upload Item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "content",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/items/{item_id}/settings",
              managedFields: [],
            },
          },
        },
      },
    });
    const compiled = compileWithForge(unionDoc, policy);
    const spec = compiled.operations["POST /accounts/{account_id}/items/{item_id}/versions"]!
      .stateMapping!.fullReplaceProjection!;
    expect(spec.fieldRules.toggle?.requiredSubkeys).toBeUndefined();
    expect(spec.fieldRules.shared?.requiredSubkeys).toEqual(["mode"]);
    expect(normalizeFullReplaceFieldValue({ enabled: true }, spec.fieldRules.toggle)).toEqual({
      enabled: true,
    });
    expect(
      projectFullReplaceSettings({
        liveRaw: {},
        overrides: { toggle: { enabled: true } },
        spec,
      }).outgoing,
    ).toEqual({ toggle: { enabled: true } });
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: {},
        overrides: { shared: { a: "only-a" } },
        spec,
      }),
    ).toThrow(/requires "mode"/);
    expect(
      normalizeFullReplaceFieldValue({ a: "only-a" }, { requiredSubkeys: ["mode"] }),
    ).toBeUndefined();
    expect(
      normalizeFullReplaceFieldValue({ mode: "smart", a: "ok" }, { requiredSubkeys: ["mode"] }),
    ).toEqual({ a: "ok", mode: "smart" });
  });

  it("treats omitted set-array as distinct from explicit [] unless opted into emptySetEqualsOmittedKeys (Pass 23 Finding 3)", () => {
    const spec = {
      autoCarryFields: ["methods", "compatibility_flags"],
      managedFields: [],
      ignoredReadFields: [],
      unreadableWriteFields: [],
      fieldRules: {
        methods: { isSetArray: true },
        compatibility_flags: { isSetArray: true },
      },
    };

    // Default: omitted live field vs explicit [] (e.g. clearing server default ["GET"]) is a real change
    const defaultClear = projectFullReplaceSettings({
      liveRaw: {},
      overrides: { methods: [] },
      spec,
    });
    expect(defaultClear.outgoing).toEqual({ methods: [] });
    expect(defaultClear.changedKeys).toEqual(["methods"]);

    // Opt-in: compatibility_flags treats omitted and [] as equivalent no-op
    const optedIn = projectFullReplaceSettings({
      liveRaw: {},
      overrides: { compatibility_flags: [] },
      spec,
      emptySetEqualsOmittedKeys: new Set(["compatibility_flags"]),
    });
    expect(optedIn.outgoing).toEqual({ compatibility_flags: [] });
    expect(optedIn.changedKeys).toEqual([]);
  });

  it("uses total UTF-16 code-unit key ordering so localeCompare-equal keys never produce spurious diffs (Pass 30 Finding 4)", () => {
    const composed = "\u00e9";
    const decomposed = "e\u0301";
    const spec = {
      autoCarryFields: ["vars"],
      managedFields: [],
      ignoredReadFields: [],
      unreadableWriteFields: [],
      fieldRules: {},
    };
    const liveVal = { [composed]: 1, [decomposed]: 2 };
    const reversedVal = { [decomposed]: 2, [composed]: 1 };

    expect(JSON.stringify(canonicalizeJsonValue(liveVal))).toBe(
      JSON.stringify(canonicalizeJsonValue(reversedVal)),
    );

    const projected = projectFullReplaceSettings({
      liveRaw: { vars: liveVal },
      overrides: { vars: reversedVal },
      spec,
    });
    expect(projected.changedKeys).toEqual([]);
    expect(projected.clearedKeys).toEqual([]);
  });

  it("keeps inherited settings when an override key is explicitly undefined (Pass 65 Finding 2)", () => {
    const spec: CompiledFullReplaceProjection = {
      autoCarryFields: ["limits", "tags"],
      managedFields: [],
      ignoredReadFields: [],
      unreadableWriteFields: [],
      fieldRules: {
        limits: { allowedSubkeys: ["cpu_ms"], omitEmptyObject: true },
        tags: { isSetArray: true },
      },
    };
    const keepProjected = projectFullReplaceSettings({
      liveRaw: { limits: { cpu_ms: 50 }, tags: ["prod"] },
      overrides: { limits: undefined, tags: undefined },
      spec,
    });
    expect(keepProjected.outgoing).toEqual({ limits: { cpu_ms: 50 }, tags: ["prod"] });
    expect(keepProjected.changedKeys).toEqual([]);
    expect(keepProjected.clearedKeys).toEqual([]);

    const clearProjected = projectFullReplaceSettings({
      liveRaw: { limits: { cpu_ms: 50 }, tags: ["prod"] },
      overrides: { limits: null },
      spec,
    });
    expect(clearProjected.outgoing).toEqual({ tags: ["prod"] });
    expect(clearProjected.changedKeys).toEqual(["limits"]);
    expect(clearProjected.clearedKeys).toEqual(["limits"]);
  });

  it("enforces minProperties, maxProperties, and objectBranches after merging overrides (Pass 68 Finding 3)", () => {
    const spec: CompiledFullReplaceProjection = {
      autoCarryFields: ["policy", "bounds", "optionalBounds"],
      managedFields: [],
      ignoredReadFields: [],
      unreadableWriteFields: [],
      fieldRules: {
        policy: {
          objectBranches: [
            { requiredSubkeys: ["retries"], maxProperties: 1 },
            { requiredSubkeys: ["duration"], maxProperties: 1 },
          ],
          omitEmptyObject: true,
        },
        bounds: {
          minProperties: 2,
          maxProperties: 3,
        },
        optionalBounds: {
          minProperties: 1,
          maxProperties: 2,
          omitEmptyObject: true,
        },
      },
    };
    const mergeableKeys = new Set(["policy", "bounds", "optionalBounds"]);

    // Merging a second branch key without clearing the live branch key violates objectBranches/maxProperties
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { policy: { retries: 2 } },
        overrides: { policy: { duration: 5 } },
        spec,
        mergeableKeys,
      }),
    ).toThrow(/do not match any allowed schema branch/);

    // Clearing the live branch key while setting the new branch key succeeds
    const switched = projectFullReplaceSettings({
      liveRaw: { policy: { retries: 2 } },
      overrides: { policy: { retries: null, duration: 5 } },
      spec,
      mergeableKeys,
    });
    expect(switched.outgoing).toEqual({ policy: { duration: 5 } });
    expect(switched.changedKeys).toEqual(["policy"]);
    expect(switched.clearedKeys).toEqual(["policy"]);

    // Clearing all keys on an omitEmptyObject branch-constrained field omits it cleanly
    const clearedPolicy = projectFullReplaceSettings({
      liveRaw: { policy: { retries: 2 } },
      overrides: { policy: { retries: null } },
      spec,
      mergeableKeys,
    });
    expect(clearedPolicy.outgoing).toEqual({});
    expect(clearedPolicy.clearedKeys).toEqual(["policy"]);

    // Exceeding maxProperties after merge throws
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { bounds: { a: 1, b: 2, c: 3 } },
        overrides: { bounds: { d: 4 } },
        spec,
        mergeableKeys,
      }),
    ).toThrow(/allows at most 3 properties/);

    // Dropping below minProperties after merge throws (when omitEmptyObject is not set)
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { bounds: { a: 1, b: 2 } },
        overrides: { bounds: { b: null } },
        spec,
        mergeableKeys,
      }),
    ).toThrow(/requires at least 2 properties/);

    // Explicit empty object rejected when minProperties >= 1 and omitEmptyObject is absent
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { bounds: { a: 1, b: 2 } },
        overrides: { bounds: { a: null, b: null } },
        spec,
        mergeableKeys,
      }),
    ).toThrow(/requires at least 2 properties/);

    // Malformed live object violating objectBranches or bounds is dropped and flagged in unmodeledDroppedKeys
    const malformedLive = projectFullReplaceSettings({
      liveRaw: { policy: { retries: 2, duration: 5 }, bounds: { a: 1 }, optionalBounds: { a: 1, b: 2, c: 3 } },
      overrides: {},
      spec,
      mergeableKeys,
    });
    expect(malformedLive.outgoing).toEqual({});
    expect(malformedLive.unmodeledDroppedKeys).toEqual(["bounds", "optionalBounds", "policy"]);
  });
});

