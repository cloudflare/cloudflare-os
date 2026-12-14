import { describe, expect, it } from "vitest";
import { CF_OPERATIONS, CF_SLICES, FORGE_PROVENANCE } from "../src/metadata/generated/cf-catalog.js";
import { validateSliceLifecycleAndConfigurator } from "../scripts/forge-compiler.js";
import type {
  CompiledOperationMetadata,
  SliceMetadataSpec,
} from "../src/metadata/overlay-policy.js";
import {
  assertLifecycleTransition,
  buildParentCreationUrlFromSpec,
  buildResourceUrlFromSpec,
  computeGrantedResourcePatterns,
  computeOAuthScopesForResourcePatterns,
  evaluateIncrementalGrantStatus,
  isCreationConflictStatus,
  isCreationForbiddenStatus,
  parseParentCreationUrlFromSpec,
  parseResourceUrlFromSpec,
  validateCreationReceiptReplay,
  validateUrlParam,
} from "../src/resource-lifecycle.js";
import { compileConfiguratorUiModules } from "../scripts/configurator-compiler.js";

describe("lifecycle URL engine", () => {
  it("builds and parses resource URLs with normalization", () => {
    const acctSlice = CF_SLICES["account-observability"];
    expect(acctSlice.lifecycle).toBeDefined();
    if (!acctSlice.lifecycle) return;

    const url = buildResourceUrlFromSpec(acctSlice.lifecycle, {
      accountId: "0123456789ABCDEF0123456789ABCDEF",
    });
    expect(url).toBe(
      "https://dash.cloudflare.com/0123456789abcdef0123456789abcdef/workers-and-pages/observability",
    );
    expect(parseResourceUrlFromSpec(acctSlice.lifecycle, url)).toEqual({
      accountId: "0123456789abcdef0123456789abcdef",
    });
  });

  it("rejects mismatched host or invalid param format", () => {
    const workerSlice = CF_SLICES["worker-script"];
    expect(workerSlice.lifecycle).toBeDefined();
    if (!workerSlice.lifecycle) return;

    expect(
      parseResourceUrlFromSpec(
        workerSlice.lifecycle,
        "https://evil.example/0123456789abcdef0123456789abcdef/workers/services/view/api-worker",
      ),
    ).toBeNull();
    expect(
      parseResourceUrlFromSpec(
        workerSlice.lifecycle,
        "https://dash.cloudflare.com/not-an-account/workers/services/view/api-worker",
      ),
    ).toBeNull();
  });

  it("round-trips parent creation URLs", () => {
    const workerSlice = CF_SLICES["worker-script"];
    expect(workerSlice.lifecycle).toBeDefined();
    if (!workerSlice.lifecycle) return;

    const url = buildParentCreationUrlFromSpec(workerSlice.lifecycle, {
      accountId: "0123456789abcdef0123456789abcdef",
    });
    expect(url).toBe(
      "https://dash.cloudflare.com/0123456789abcdef0123456789abcdef/workers-and-pages",
    );
    expect(parseParentCreationUrlFromSpec(workerSlice.lifecycle, url)).toEqual({
      accountId: "0123456789abcdef0123456789abcdef",
    });
  });

  it("omits rejected input values from URL validation errors (1396-P15-3)", () => {
    const workerSlice = CF_SLICES["worker-script"];
    expect(workerSlice.lifecycle).toBeDefined();
    if (!workerSlice.lifecycle) return;

    const secretLikeValue = "cf-secret-token-should-never-leak-9f8e7d6c";
    let patternErr: unknown;
    try {
      buildResourceUrlFromSpec(workerSlice.lifecycle, {
        accountId: secretLikeValue,
        scriptName: "api-worker",
      });
    } catch (err) {
      patternErr = err;
    }
    expect(patternErr).toBeInstanceOf(Error);
    const msg = (patternErr as Error).message;
    expect(msg).toContain("accountId");
    expect(msg).toContain("does not match pattern");
    expect(msg).not.toContain(secretLikeValue);
  });

  it("enforces case-sensitive creatablePattern without inheriting bind flags (1396-P18-3)", () => {
    const workerSlice = CF_SLICES["worker-script"];
    expect(workerSlice.lifecycle).toBeDefined();
    if (!workerSlice.lifecycle) return;

    const scriptParam = workerSlice.lifecycle.urlParams.find((p) => p.name === "scriptName");
    expect(scriptParam).toBeDefined();
    if (!scriptParam) return;

    // Bind mode accepts legacy mixed-case Worker names (bind flags: "i").
    expect(validateUrlParam(scriptParam, "MyWorker", "bind")).toBe("MyWorker");
    expect(validateUrlParam(scriptParam, "my-worker-1", "bind")).toBe("my-worker-1");

    // Create mode uses creatablePattern without inheriting bind's "i" flag: rejects uppercase.
    expect(() => validateUrlParam(scriptParam, "MyWorker", "create")).toThrow(/does not match pattern/);
    expect(validateUrlParam(scriptParam, "my-worker-1", "create")).toBe("my-worker-1");
    expect(validateUrlParam(scriptParam, "a0-worker", "create")).toBe("a0-worker");

    // Verify the compiled configurator also uses case-sensitive regex when creatablePattern is set.
    const customSlice: SliceMetadataSpec = {
      ...workerSlice,
      configurator: {
        ...workerSlice.configurator!,
        bindUi: {
          ...workerSlice.configurator!.bindUi,
          fields: [
            ...workerSlice.configurator!.bindUi.fields,
            {
              name: "scriptName",
              label: "Script Name",
              description: "Worker name",
              placeholder: "my-worker",
              kind: "text",
            },
          ],
          urlParams: workerSlice.lifecycle.urlParams,
        },
      },
    };
    const mods = compileConfiguratorUiModules({
      slices: { "worker-script": customSlice },
      operations: CF_OPERATIONS,
      actions: {},
      provenance: FORGE_PROVENANCE,
    });
    const bindMod = mods.find((m) => m.fileName === customSlice.configurator!.bindUi.fileName);
    expect(bindMod?.source).toContain("/^[a-z0-9][a-z0-9-]{0,62}$/.test(values.scriptName.trim())");
    expect(bindMod?.source).not.toContain("/^[a-z0-9][a-z0-9-]{0,62}$/i.test(values.scriptName.trim())");
  });
});

describe("lifecycle state machine & create-once idempotency guards", () => {
  it("allows declared transitions and rejects undeclared transitions", () => {
    const workerSlice = CF_SLICES["worker-script"];
    expect(workerSlice.lifecycle).toBeDefined();
    const lifecycle = workerSlice.lifecycle;
    if (!lifecycle) return;

    expect(() =>
      assertLifecycleTransition(lifecycle, "pending-creation", "bound"),
    ).not.toThrow();
    expect(() =>
      assertLifecycleTransition(lifecycle, "bound", "deleted"),
    ).not.toThrow();
    expect(() =>
      assertLifecycleTransition(lifecycle, "deleted", "bound"),
    ).toThrow(/Invalid lifecycle transition/);
  });

  it("classifies creation conflict/forbidden statuses and validates receipts", () => {
    const workerSlice = CF_SLICES["worker-script"];
    expect(workerSlice.lifecycle).toBeDefined();
    if (!workerSlice.lifecycle) return;

    expect(isCreationConflictStatus(workerSlice.lifecycle, 409)).toBe(true);
    expect(isCreationForbiddenStatus(workerSlice.lifecycle, 403)).toBe(true);

    const receipt = {
      userObjectId: "user-1",
      accountId: "0123456789abcdef0123456789abcdef",
      resourceKind: "worker-script" as const,
      resourceId: "0123456789abcdef0123456789abcdef/api-worker",
      authorityId: "auth-1",
      creationFence: "nonce-1",
      createdAt: "2026-01-01T00:00:00Z",
    };

    expect(
      validateCreationReceiptReplay(receipt, "user-1", receipt.accountId, receipt.resourceId),
    ).toEqual({ valid: true });
    expect(
      validateCreationReceiptReplay(receipt, "user-2", receipt.accountId, receipt.resourceId),
    ).toEqual({ valid: false, reason: "cross_owner_replay_rejected" });
  });
});

describe("incremental OAuth scope tiers", () => {
  it("distinguishes baseline vs incremental grants and computes resource patterns", () => {
    const workerSlice = CF_SLICES["worker-script"];
    expect(workerSlice.lifecycle).toBeDefined();
    if (!workerSlice.lifecycle) return;

    const baselineOnly = evaluateIncrementalGrantStatus(
      workerSlice.lifecycle,
      workerSlice.lifecycle.baselineOAuthScopes,
    );
    expect(baselineOnly.hasBaseline).toBe(true);
    expect(baselineOnly.hasIncrementalGrant).toBe(false);
    expect(baselineOnly.missingIncrementalScopes).toContain("workers-scripts.admin");

    const fullScopes = [
      ...workerSlice.lifecycle.baselineOAuthScopes,
      ...(workerSlice.lifecycle.incrementalGrant?.scopes ?? []),
    ];
    const fullStatus = evaluateIncrementalGrantStatus(workerSlice.lifecycle, fullScopes);
    expect(fullStatus.hasBaseline).toBe(true);
    expect(fullStatus.hasIncrementalGrant).toBe(true);
    expect(fullStatus.missingIncrementalScopes).toEqual([]);

    const patterns = computeGrantedResourcePatterns(CF_SLICES, fullScopes);
    expect(patterns).toContain("https://dash.cloudflare.com/workers-and-pages/admin");
    expect(
      computeOAuthScopesForResourcePatterns(
        CF_SLICES,
        ["https://dash.cloudflare.com/workers-and-pages/admin"],
        { includePrivateGrants: true },
      ),
    ).toContain("workers-scripts.admin");
  });
});

describe("forge-compiler lifecycle & configurator validation", () => {
  const baseOperations: Record<string, CompiledOperationMetadata> = {
    "POST /accounts/{account_id}/workers/workers":
      CF_OPERATIONS["POST /accounts/{account_id}/workers/workers"],
  };

  it("rejects bad regex in urlParams", () => {
    const base = CF_SLICES["worker-script"];
    if (!base.lifecycle) throw new Error("missing lifecycle");
    const slice: SliceMetadataSpec = {
      ...base,
      lifecycle: {
        ...base.lifecycle,
        urlParams: [{ ...base.lifecycle.urlParams[0], pattern: "[unclosed" }, ...base.lifecycle.urlParams.slice(1)],
      },
    };
    expect(() =>
      validateSliceLifecycleAndConfigurator("worker-script", slice, baseOperations, new Set()),
    ).toThrow(/invalid regex/);
  });

  it("rejects missing creation operationKey", () => {
    const base = CF_SLICES["worker-script"];
    if (!base.lifecycle?.creation) throw new Error("missing creation");
    const slice: SliceMetadataSpec = {
      ...base,
      lifecycle: {
        ...base.lifecycle,
        creation: {
          ...base.lifecycle.creation,
          operationKey: "POST /missing/op",
        },
      },
    };
    expect(() =>
      validateSliceLifecycleAndConfigurator("worker-script", slice, baseOperations, new Set()),
    ).toThrow(/does not exist in compiled operations/);
  });

  it("rejects missing clearOnParentChange on dependent field", () => {
    const base = CF_SLICES["worker-script"];
    if (!base.configurator) throw new Error("missing configurator");
    const slice: SliceMetadataSpec = {
      ...base,
      configurator: {
        ...base.configurator,
        bindUi: {
          ...base.configurator.bindUi,
          fields: [
            { ...base.configurator.bindUi.fields[0], clearOnParentChange: [] },
            ...base.configurator.bindUi.fields.slice(1),
          ],
        },
      },
    };
    expect(() =>
      validateSliceLifecycleAndConfigurator("worker-script", slice, baseOperations, new Set()),
    ).toThrow(/clearOnParentChange/);
  });

  it("rejects mismatched grantPattern between lifecycle and configurator", () => {
    const base = CF_SLICES["worker-script"];
    if (!base.configurator?.createUi?.incrementalGrant) {
      throw new Error("missing createUi incrementalGrant");
    }
    const slice: SliceMetadataSpec = {
      ...base,
      configurator: {
        ...base.configurator,
        createUi: {
          ...base.configurator.createUi,
          incrementalGrant: {
            ...base.configurator.createUi.incrementalGrant,
            grantPattern: "https://dash.cloudflare.com/other/admin",
          },
        },
      },
    };
    expect(() =>
      validateSliceLifecycleAndConfigurator("worker-script", slice, baseOperations, new Set()),
    ).toThrow(/does not match lifecycle.incrementalGrant.grantPattern/);
  });
});
