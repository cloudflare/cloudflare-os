import { describe, expect, it } from "vitest";
import { CF_OPERATIONS, CF_SLICES } from "../src/metadata/generated/cf-catalog.js";
import { validateSliceLifecycle } from "@gadgets/gatekeeper-kit/policy-compiler";
import type { CompiledOperationMetadata, SliceMetadataSpec } from "@gadgets/gatekeeper-kit/policy";
import {
  assertLifecycleTransition,
  buildParentCreationUrlFromSpec,
  buildResourceUrlFromSpec,
  computeGrantedResourcePatterns,
  computeOAuthScopesForResourcePatterns,
  evaluateIncrementalGrantStatus,
  parseParentCreationUrlFromSpec,
  parseResourceUrlFromSpec,
  validateUrlParam,
} from "@gadgets/gatekeeper-kit/resource-lifecycle";
import {
  grantedCloudflarePatternsWithPrivateGrants,
  requiredOAuthScopesForResources,
  WORKER_ADMIN_GRANT,
} from "../src/resources.js";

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

    // Create mode uses creatablePattern without inheriting bind's "i" flag: rejects uppercase
    // and trailing/leading hyphens per Cloudflare Workers subdomain rules.
    expect(() => validateUrlParam(scriptParam, "MyWorker", "create")).toThrow(/does not match pattern/);
    expect(() => validateUrlParam(scriptParam, "edge-", "create")).toThrow(/does not match pattern/);
    expect(() => validateUrlParam(scriptParam, "-edge", "create")).toThrow(/does not match pattern/);
    expect(() => validateUrlParam(scriptParam, "-", "create")).toThrow(/does not match pattern/);
    expect(() => validateUrlParam(scriptParam, "a".repeat(64), "create")).toThrow(/does not match pattern/);
    expect(validateUrlParam(scriptParam, "a", "create")).toBe("a");
    expect(validateUrlParam(scriptParam, "a1", "create")).toBe("a1");
    expect(validateUrlParam(scriptParam, "a".repeat(63), "create")).toBe("a".repeat(63));
    expect(validateUrlParam(scriptParam, "my-worker-1", "create")).toBe("my-worker-1");
    expect(validateUrlParam(scriptParam, "a0-worker", "create")).toBe("a0-worker");
  });
});

describe("lifecycle state machine", () => {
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
    expect(workerSlice.lifecycle.baselineOAuthScopes).toEqual([
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
    ]);
    const fullStatus = evaluateIncrementalGrantStatus(workerSlice.lifecycle, fullScopes);
    expect(fullStatus.hasBaseline).toBe(true);
    expect(fullStatus.hasIncrementalGrant).toBe(true);
    expect(fullStatus.missingIncrementalScopes).toEqual([]);
    expect(computeGrantedResourcePatterns(CF_SLICES, ["workers-scripts.admin"])).not.toContain(
      "https://dash.cloudflare.com/workers-and-pages/admin",
    );
    expect(
      computeGrantedResourcePatterns(CF_SLICES, ["workers-scripts.edit", "workers-scripts.admin"]),
    ).toContain("https://dash.cloudflare.com/workers-and-pages/admin");
    const patterns = computeGrantedResourcePatterns(CF_SLICES, fullScopes);
    expect(patterns).toContain("https://dash.cloudflare.com/workers-and-pages/admin");
    expect(
      computeOAuthScopesForResourcePatterns(
        CF_SLICES,
        ["https://dash.cloudflare.com/workers-and-pages/admin"],
        { includePrivateGrants: true },
      ),
    ).toEqual(["workers-scripts.edit", "workers-scripts.admin"]);
    // Worker-specific Admin grant in resources.ts accepts Metadata Read + Editor + Admin without Content Read
    const adminNoContentScopes = [
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ];
    expect(grantedCloudflarePatternsWithPrivateGrants(adminNoContentScopes)).toContain(
      WORKER_ADMIN_GRANT,
    );
    expect(requiredOAuthScopesForResources([WORKER_ADMIN_GRANT])).toEqual(adminNoContentScopes);
  });
});

describe("forge-compiler lifecycle validation", () => {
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
    expect(() => validateSliceLifecycle("worker-script", slice, baseOperations)).toThrow(
      /invalid regex/,
    );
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
    expect(() => validateSliceLifecycle("worker-script", slice, baseOperations)).toThrow(
      /does not exist in compiled operations/,
    );
  });

  it("rejects incrementalGrant.grantPattern colliding with worker-script baseline pattern", () => {
    const base = CF_SLICES["worker-script"];
    if (!base.lifecycle?.incrementalGrant) throw new Error("missing incrementalGrant");
    const slice: SliceMetadataSpec = {
      ...base,
      lifecycle: {
        ...base.lifecycle,
        incrementalGrant: {
          ...base.lifecycle.incrementalGrant,
          grantPattern: base.lifecycle.urlPattern!,
        },
      },
    };
    expect(() => validateSliceLifecycle("worker-script", slice, baseOperations)).toThrow(
      /collides with baseline urlPattern/,
    );
  });

  it("rejects duplicate placeholder in creation acceptedParentUrlTemplates", () => {
    const base = CF_SLICES["worker-script"];
    if (!base.lifecycle?.creation) throw new Error("missing creation");
    const slice: SliceMetadataSpec = {
      ...base,
      lifecycle: {
        ...base.lifecycle,
        creation: {
          ...base.lifecycle.creation,
          acceptedParentUrlTemplates: [
            "/{accountId}/workers-and-pages/{accountId}",
          ],
        },
      },
    };
    expect(() => validateSliceLifecycle("worker-script", slice, baseOperations)).toThrow(
      /contains duplicate placeholder "accountId"/,
    );
  });
});
