import { describe, expect, it } from "vitest";
import {
  ACCOUNT_OBSERVABILITY_RESOURCE,
  ALL_CLOUDFLARE_RESOURCES,
  WORKER_ADMIN_GRANT,
  WORKER_ADMIN_SCOPE,
  WORKER_CREATION_SCOPES,
  WORKER_EDITOR_GRANT,
  WORKER_OBSERVABILITY_RESOURCE,
  WORKER_READ_SCOPES,
  WORKER_SCRIPT_RESOURCE,
  WORKER_SCRIPT_SCOPES,
  accountObservabilityUrl,
  accountSubresourceId,
  assertCreatableWorkerScriptName,
  grantedCloudflarePatternsWithPrivateGrants,
  grantedCloudflareResourcePatterns,
  grantedObservabilityResourcePatterns,
  hasAccountTelemetryProbeScopes,
  hasWorkerEditorScopes,
  hasWorkerReadScopes,
  isPrivateCloudflareGrant,
  oauthScopesForResources,
  observabilityScopesForResources,
  observabilitySubresourceId,
  parseCloudflareResourceUrl,
  parseObservabilityResourceUrl,
  parseObservabilitySubresourceId,
  parseWorkerCreationConfiguration,
  workerAccountUrl,
  isWorkerContentSubresourceId,
  workerContentSubresourceId,
  workerLegacyContentSubresourceId,
  workerLegacyVersionContentSubresourceId,
  workerLegacyVersionSubresourceId,
  workerObservabilityUrl,
  workerScriptSubresourceId,
  workerScriptUrl,
  workerVersionSubresourceId,
  workerVersionsSubresourceId,
} from "../src/resources.js";
import { BILLING_SCOPES, persistentScopesForResources } from "../src/oauth.js";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";

describe("Cloudflare observability resources", () => {
  it("round-trips account observability URLs", () => {
    const url = accountObservabilityUrl(ACCOUNT_ID);

    expect(url).toBe(`https://dash.cloudflare.com/${ACCOUNT_ID}/workers-and-pages/observability`);
    expect(parseObservabilityResourceUrl(url)).toEqual({ accountId: ACCOUNT_ID });
  });

  it("round-trips Worker observability URLs", () => {
    const url = workerObservabilityUrl(ACCOUNT_ID, "api/production");

    expect(url).toBe(
      `https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/api%2Fproduction/production/observability`,
    );
    expect(parseObservabilityResourceUrl(url)).toEqual({
      accountId: ACCOUNT_ID,
      workerName: "api/production",
    });
  });

  it("accepts harmless dashboard state and a trailing slash", () => {
    expect(
      parseObservabilityResourceUrl(`${accountObservabilityUrl(ACCOUNT_ID)}/?time-window=1h#logs`),
    ).toEqual({ accountId: ACCOUNT_ID });
  });

  it("rejects lookalike dashboard URLs", () => {
    expect(() =>
      parseObservabilityResourceUrl(
        "https://example.com/account-id/workers-and-pages/observability",
      ),
    ).toThrow("Unsupported Cloudflare observability URL");
    expect(() =>
      parseObservabilityResourceUrl(
        "https://dash.cloudflare.com/account-id/workers/services/view/api/production/metrics",
      ),
    ).toThrow("Unsupported Cloudflare observability URL");
  });

  it("rejects malformed account IDs and URL encoding", () => {
    expect(() => accountObservabilityUrl("account-id")).toThrow("account ID");
    expect(() =>
      parseObservabilityResourceUrl(
        "https://dash.cloudflare.com/%EA/workers-and-pages/observability",
      ),
    ).toThrow("Unsupported Cloudflare observability URL");
  });
});

describe("Cloudflare observability subresource IDs", () => {
  it("names an account by one spelling however its ID was entered", () => {
    // Requirements are deduplicated and indexed by the ID string, so two spellings of one account
    // would be two resources an observer must be granted separately.
    const id = observabilitySubresourceId(ACCOUNT_ID.toUpperCase());

    expect(id).toBe(`account/${ACCOUNT_ID}`);
    expect(parseObservabilitySubresourceId(id)).toBe(ACCOUNT_ID);
  });

  it("refuses every ID it would not have made", () => {
    // Read back from an observation, an ID is untrusted input: anything other than the canonical
    // spelling is refused rather than read as some nearby account.
    for (const id of [
      `account/${ACCOUNT_ID.toUpperCase()}`,
      `observability/account/${ACCOUNT_ID}`,
      `account/${ACCOUNT_ID}/worker/${"a".repeat(32)}`,
      `accounts/${ACCOUNT_ID}`,
      `account/account-id`,
      `%61ccount/${ACCOUNT_ID}`,
    ]) {
      expect(() => parseObservabilitySubresourceId(id), id).toThrow();
    }
  });
});

describe("Cloudflare observability OAuth scopes", () => {
  const observabilityScopes = ["workers-observability.read", "workers-scripts.metadata_read"];

  it("keeps billing-only connections free of observability scopes", () => {
    expect(persistentScopesForResources([])).toEqual(BILLING_SCOPES);
    expect(persistentScopesForResources([])).not.toContain("workers-observability.read");
    expect(persistentScopesForResources([])).not.toContain("workers-scripts.metadata_read");
    expect(observabilityScopesForResources([])).toEqual([]);
  });

  it("does not request observability for an explicit empty resource list", () => {
    expect(observabilityScopesForResources([])).not.toContain("workers-observability.read");
    expect(observabilityScopesForResources([])).not.toContain("workers-scripts.metadata_read");
  });

  it.each([
    ["account", [ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern]],
    ["Worker", [WORKER_OBSERVABILITY_RESOURCE.urlPattern]],
  ])("requests both observability scopes for %s target", (_, patterns) => {
    expect(observabilityScopesForResources(patterns)).toEqual(observabilityScopes);
    expect(persistentScopesForResources(patterns)).toEqual([
      ...BILLING_SCOPES,
      ...observabilityScopes,
    ]);
  });
  it("requests all advertised Cloudflare scopes (observability + read-only Workers) when resource list is omitted", () => {
    expect(observabilityScopesForResources(undefined)).toEqual(observabilityScopes);
    expect(persistentScopesForResources(undefined)).toEqual([
      ...BILLING_SCOPES,
      ...observabilityScopes,
      "workers-scripts.content_read",
    ]);
  });

  it("rejects unknown resource patterns", () => {
    expect(() => observabilityScopesForResources(["https://example.com/*"])).toThrow(
      "Unsupported Cloudflare resource type",
    );
  });

  it("grants only account observability with a legacy workers-observability.read-only grant", () => {
    expect(grantedObservabilityResourcePatterns(["workers-observability.read"])).toEqual([
      ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern,
    ]);
  });

  it("grants both observability resource types when both scopes are held", () => {
    expect(grantedObservabilityResourcePatterns(observabilityScopes)).toEqual([
      ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern,
      WORKER_OBSERVABILITY_RESOURCE.urlPattern,
    ]);
  });

  it.each([
    { label: "metadata_read alone", scopes: ["workers-scripts.metadata_read"] },
    { label: "unrelated scopes", scopes: ["user-details.read"] },
    { label: "billing scopes", scopes: BILLING_SCOPES },
  ])("grants neither observability resource type with $label", ({ scopes }) => {
    expect(grantedObservabilityResourcePatterns(scopes)).toEqual([]);
  });
});
describe("All 3 Cloudflare capability resources", () => {
  it("exposes all 3 grantable resources with stable observability IDs", () => {
    expect(ALL_CLOUDFLARE_RESOURCES).toHaveLength(3);
    expect(ALL_CLOUDFLARE_RESOURCES.every((r) => r.grantable)).toBe(true);
    expect(ALL_CLOUDFLARE_RESOURCES.map((r) => r.id)).toEqual([
      "account-observability",
      "worker-observability",
      "worker-script",
    ]);
  });

  it("round-trips every resource URL through parseCloudflareResourceUrl", () => {
    expect(parseCloudflareResourceUrl(accountObservabilityUrl(ACCOUNT_ID))).toEqual({
      kind: "account-observability",
      accountId: ACCOUNT_ID,
    });
    expect(parseCloudflareResourceUrl(workerObservabilityUrl(ACCOUNT_ID, "edge-api"))).toEqual({
      kind: "worker-observability",
      accountId: ACCOUNT_ID,
      workerName: "edge-api",
    });
    expect(parseCloudflareResourceUrl(workerScriptUrl(ACCOUNT_ID, "billing-worker"))).toEqual({
      kind: "worker-script",
      accountId: ACCOUNT_ID,
      scriptName: "billing-worker",
    });
    expect(parseCloudflareResourceUrl(workerScriptUrl(ACCOUNT_ID, "_internal"))).toEqual({
      kind: "worker-script",
      accountId: ACCOUNT_ID,
      scriptName: "_internal",
    });
    expect(
      parseWorkerCreationConfiguration(workerScriptUrl(ACCOUNT_ID, "_internal")),
    ).toEqual({ accountId: ACCOUNT_ID });
  });

  it("formats canonical account subresource IDs", () => {
    expect(accountSubresourceId(ACCOUNT_ID)).toBe(`account/${ACCOUNT_ID}`);
    expect(workerScriptSubresourceId(ACCOUNT_ID, "billing-worker")).toBe(
      `account/${ACCOUNT_ID}/worker/billing-worker`,
    );
    expect(workerContentSubresourceId(ACCOUNT_ID, "billing-worker")).toBe(
      `account/${ACCOUNT_ID}/worker-content/billing-worker`,
    );
    expect(workerContentSubresourceId(ACCOUNT_ID.toUpperCase(), "billing-worker")).toBe(
      `account/${ACCOUNT_ID}/worker-content/billing-worker`,
    );
    const v1 = "00000001-0001-4000-8000-000000000001";
    const pinnedContent = workerContentSubresourceId(ACCOUNT_ID, "billing-worker", v1.toUpperCase());
    expect(pinnedContent).toBe(`account/${ACCOUNT_ID}/worker-content/billing-worker/version/${v1}`);
    expect(isWorkerContentSubresourceId(pinnedContent)).toBe(true);
    expect(() => workerContentSubresourceId(ACCOUNT_ID, "billing-worker", "not-a-uuid")).toThrow(
      /Invalid Cloudflare Worker version subresource ID/,
    );
    const verMeta = workerVersionSubresourceId(ACCOUNT_ID, "billing-worker");
    const pinnedVerMeta = workerVersionSubresourceId(ACCOUNT_ID, "billing-worker", v1.toUpperCase());
    const versionsMeta = workerVersionsSubresourceId(ACCOUNT_ID, "billing-worker");
    const legacyVerMeta = workerLegacyVersionSubresourceId(ACCOUNT_ID, "billing-worker", v1);
    const legacyVerExactMeta = workerLegacyVersionSubresourceId(ACCOUNT_ID, "billing-worker", v1, true);
    const legacyVerContent = workerLegacyVersionContentSubresourceId(ACCOUNT_ID, "billing-worker", v1);
    const legacyVerExactContent = workerLegacyVersionContentSubresourceId(ACCOUNT_ID, "billing-worker", v1, true);
    const legacyContent = workerLegacyContentSubresourceId(ACCOUNT_ID, "billing-worker");
    expect(verMeta).toBe(`account/${ACCOUNT_ID}/worker-version/billing-worker`);
    expect(pinnedVerMeta).toBe(`account/${ACCOUNT_ID}/worker/billing-worker/version/${v1}`);
    expect(() => workerVersionSubresourceId(ACCOUNT_ID, "billing-worker", "not-a-uuid")).toThrow(/Invalid Cloudflare Worker version subresource ID/);
    expect(versionsMeta).toBe(`account/${ACCOUNT_ID}/worker-versions/billing-worker`);
    expect(legacyVerMeta).toBe(`account/${ACCOUNT_ID}/worker/billing-worker/legacy-version/${v1}`);
    expect(legacyVerExactMeta).toBe(`account/${ACCOUNT_ID}/worker/billing-worker/legacy-version-exact/${v1}`);
    expect(legacyVerContent).toBe(`account/${ACCOUNT_ID}/worker-content/billing-worker/legacy-version/${v1}`);
    expect(legacyVerExactContent).toBe(`account/${ACCOUNT_ID}/worker-content/billing-worker/legacy-version-exact/${v1}`);
    expect(legacyContent).toBe(`account/${ACCOUNT_ID}/worker-legacy-content/billing-worker`);
    expect(isWorkerContentSubresourceId(workerContentSubresourceId(ACCOUNT_ID, "billing-worker"))).toBe(true);
    expect(isWorkerContentSubresourceId(legacyVerContent)).toBe(true);
    expect(isWorkerContentSubresourceId(legacyVerExactContent)).toBe(true);
    expect(isWorkerContentSubresourceId(legacyContent)).toBe(true);
    expect(isWorkerContentSubresourceId(verMeta)).toBe(false);
    expect(isWorkerContentSubresourceId(pinnedVerMeta)).toBe(false);
    expect(isWorkerContentSubresourceId(versionsMeta)).toBe(false);
    expect(isWorkerContentSubresourceId(legacyVerMeta)).toBe(false);
    expect(isWorkerContentSubresourceId(legacyVerExactMeta)).toBe(false);
    expect(
      isWorkerContentSubresourceId(
        `account/${ACCOUNT_ID}/worker-content/billing-worker/version/${v1}`,
      ),
    ).toBe(true);

  });

  it("rejects malformed identifiers and unknown dashboard paths", () => {
    expect(() => parseCloudflareResourceUrl(`https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/-bad-name`))
      .toThrow();
    expect(() => parseCloudflareResourceUrl(`https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/bad%0Aname/production/observability`))
      .toThrow("Unsupported Cloudflare resource URL");
    expect(() => parseObservabilityResourceUrl(`https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/bad%0Aname/production/observability`))
      .toThrow("Unsupported Cloudflare observability URL");
    expect(() => parseCloudflareResourceUrl(`https://dash.cloudflare.com/${ACCOUNT_ID}/unknown/path`))
      .toThrow("Unsupported Cloudflare resource URL");
  });

  it("validates creatable names and account URLs", () => {
    expect(assertCreatableWorkerScriptName("my-worker-1")).toBe("my-worker-1");
    expect(assertCreatableWorkerScriptName("a")).toBe("a");
    expect(() => assertCreatableWorkerScriptName("My_Worker")).toThrow(/Invalid Cloudflare Worker name/);
    expect(() => assertCreatableWorkerScriptName("demo_worker")).toThrow(/Invalid Cloudflare Worker name/);
    expect(() => assertCreatableWorkerScriptName("-demo")).toThrow(/Invalid Cloudflare Worker name/);
    expect(() => assertCreatableWorkerScriptName("demo-")).toThrow(/Invalid Cloudflare Worker name/);
    expect(() => assertCreatableWorkerScriptName("a".repeat(64))).toThrow(/Invalid Cloudflare Worker name/);
    expect(workerAccountUrl("0123456789abcdef0123456789abcdef")).toBe(
      "https://dash.cloudflare.com/0123456789abcdef0123456789abcdef/workers-and-pages",
    );
    expect(
      parseWorkerCreationConfiguration(`https://dash.cloudflare.com/${ACCOUNT_ID.toUpperCase()}`),
    ).toEqual({ accountId: ACCOUNT_ID });
    expect(
      parseWorkerCreationConfiguration(`${workerAccountUrl(ACCOUNT_ID)}?access=edit`),
    ).toEqual({ accountId: ACCOUNT_ID });
    expect(() =>
      parseWorkerCreationConfiguration(`${workerAccountUrl(ACCOUNT_ID)}?access=read`),
    ).toThrow(/always binds with "edit" access/);
    expect(() =>
      parseWorkerCreationConfiguration(`${workerAccountUrl(ACCOUNT_ID)}?access=admin`),
    ).toThrow(/always binds with "edit" access/);
    expect(parseWorkerCreationConfiguration(accountObservabilityUrl(ACCOUNT_ID))).toEqual({
      accountId: ACCOUNT_ID,
    });
    expect(parseWorkerCreationConfiguration(workerScriptUrl(ACCOUNT_ID, "billing-worker"))).toEqual(
      { accountId: ACCOUNT_ID },
    );
    expect(() =>
      parseWorkerCreationConfiguration(`https://dash.cloudflare.com/${ACCOUNT_ID}/workers-and-pages?access=bogus`),
    ).toThrow(/Unsupported Cloudflare Worker access level/);
    expect(() =>
      parseWorkerCreationConfiguration(`https://dash.cloudflare.com/${ACCOUNT_ID}/workers-and-pages?access=read&access=admin`),
    ).toThrow(/Unsupported Cloudflare Worker access level/);
    expect(() =>
      parseWorkerCreationConfiguration(`https://evil.example/${ACCOUNT_ID}/workers-and-pages`),
    ).toThrow();
    expect(() =>
      parseWorkerCreationConfiguration(`https://dash.cloudflare.com/${ACCOUNT_ID}/r2/overview`),
    ).toThrow("Unsupported Cloudflare account URL");
    expect(() => parseWorkerCreationConfiguration("not-a-url")).toThrow();
  });

  it("maps observability and Worker script OAuth scopes cleanly", () => {
    // Requesting only worker-script requests read-only Worker scopes without observability or edit
    expect(oauthScopesForResources([WORKER_SCRIPT_RESOURCE.urlPattern])).toEqual(
      WORKER_READ_SCOPES,
    );
    expect(observabilityScopesForResources([WORKER_SCRIPT_RESOURCE.urlPattern])).toEqual([]);

    // Requesting observability requests both observability scopes without workers-scripts.edit
    expect(oauthScopesForResources([ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern])).toEqual([
      "workers-observability.read",
      "workers-scripts.metadata_read",
    ]);
    expect(persistentScopesForResources([WORKER_SCRIPT_RESOURCE.urlPattern])).toEqual([
      ...BILLING_SCOPES,
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
    ]);

    // Omitted resource list requests all advertised Cloudflare resources (observability + read-only Workers)
    // while keeping Workers Editor and Admin opt-in; explicit [] requests none.
    expect(oauthScopesForResources()).toEqual([
      "workers-observability.read",
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
    ]);
    expect(oauthScopesForResources()).not.toContain("workers-scripts.edit");
    expect(oauthScopesForResources()).not.toContain(WORKER_ADMIN_SCOPE);
    expect(oauthScopesForResources([])).toEqual([]);
    expect(oauthScopesForResources([WORKER_SCRIPT_RESOURCE.urlPattern])).not.toContain(
      "workers-scripts.edit",
    );
    expect(oauthScopesForResources([WORKER_SCRIPT_RESOURCE.urlPattern])).not.toContain(
      WORKER_ADMIN_SCOPE,
    );

    // Private incremental grant helpers elevate to Workers Editor and Workers Admin separately
    expect(isPrivateCloudflareGrant(WORKER_EDITOR_GRANT)).toBe(true);
    expect(isPrivateCloudflareGrant(WORKER_ADMIN_GRANT)).toBe(true);
    expect(isPrivateCloudflareGrant(WORKER_SCRIPT_RESOURCE.urlPattern)).toBe(false);
    expect(oauthScopesForResources([WORKER_EDITOR_GRANT])).toEqual(WORKER_SCRIPT_SCOPES);
    expect(oauthScopesForResources([WORKER_ADMIN_GRANT])).toEqual([
      ...WORKER_SCRIPT_SCOPES,
      WORKER_ADMIN_SCOPE,
    ]);
    expect(
      oauthScopesForResources([WORKER_SCRIPT_RESOURCE.urlPattern, WORKER_ADMIN_GRANT]),
    ).toEqual([...WORKER_READ_SCOPES, "workers-scripts.edit", WORKER_ADMIN_SCOPE]);
    expect(persistentScopesForResources([WORKER_EDITOR_GRANT])).toContain("workers-scripts.edit");
    expect(persistentScopesForResources([WORKER_EDITOR_GRANT])).not.toContain(WORKER_ADMIN_SCOPE);
    expect(persistentScopesForResources([WORKER_ADMIN_GRANT])).toContain(WORKER_ADMIN_SCOPE);
    expect(grantedCloudflarePatternsWithPrivateGrants([WORKER_ADMIN_SCOPE])).not.toContain(
      WORKER_ADMIN_GRANT,
    );
    expect(
      grantedCloudflarePatternsWithPrivateGrants([
        "workers-scripts.metadata_read",
        "workers-scripts.content_read",
      ]),
    ).toEqual([WORKER_SCRIPT_RESOURCE.urlPattern]);
    expect(
      grantedCloudflarePatternsWithPrivateGrants([
        "workers-scripts.metadata_read",
        "workers-scripts.edit",
      ]),
    ).toEqual([WORKER_SCRIPT_RESOURCE.urlPattern, WORKER_EDITOR_GRANT]);

    // Granted scope mapping: legacy workers-observability.read grants account observability only;
    // both observability scopes grant both; worker-script needs metadata_read + edit
    expect(grantedCloudflareResourcePatterns(["workers-observability.read"])).toEqual([
      ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern,
    ]);
    expect(
      grantedCloudflareResourcePatterns([
        "workers-observability.read",
        "workers-scripts.metadata_read",
      ]),
    ).toEqual([
      ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern,
      WORKER_OBSERVABILITY_RESOURCE.urlPattern,
    ]);
    expect(grantedCloudflareResourcePatterns(["workers-scripts.metadata_read"])).toEqual([]);
    expect(
      grantedCloudflareResourcePatterns([
        "workers-scripts.metadata_read",
        "workers-scripts.content_read",
      ]),
    ).toEqual([WORKER_SCRIPT_RESOURCE.urlPattern]);
    expect(
      grantedCloudflareResourcePatterns(["workers-scripts.metadata_read", "workers-scripts.edit"]),
    ).toEqual([WORKER_SCRIPT_RESOURCE.urlPattern]);
    expect(hasWorkerReadScopes(["workers-scripts.metadata_read"])).toBe(false);
    expect(
      hasWorkerReadScopes(["workers-scripts.metadata_read", "workers-scripts.content_read"]),
    ).toBe(true);
    expect(
      hasWorkerEditorScopes(["workers-scripts.metadata_read", "workers-scripts.content_read"]),
    ).toBe(false);
    expect(
      hasWorkerEditorScopes(["workers-scripts.metadata_read", "workers-scripts.edit"]),
    ).toBe(true);
    expect(
      grantedCloudflareResourcePatterns([
        "workers-observability.read",
        "workers-scripts.metadata_read",
        "workers-scripts.edit",
      ]),
    ).toHaveLength(3);
    expect(grantedCloudflareResourcePatterns([...WORKER_CREATION_SCOPES])).toEqual([
      WORKER_SCRIPT_RESOURCE.urlPattern,
    ]);
    expect(grantedCloudflarePatternsWithPrivateGrants([...WORKER_CREATION_SCOPES])).toEqual([
      WORKER_SCRIPT_RESOURCE.urlPattern,
      WORKER_EDITOR_GRANT,
      WORKER_ADMIN_GRANT,
    ]);

    expect(hasAccountTelemetryProbeScopes(["workers-observability.read"])).toBe(false);
    expect(hasAccountTelemetryProbeScopes(["workers-scripts.metadata_read"])).toBe(false);
    expect(
      hasAccountTelemetryProbeScopes([
        "workers-observability.read",
        "workers-scripts.metadata_read",
      ]),
    ).toBe(true);
  });

  it("documents ?access=read/edit/admin URL query parameters on WORKER_SCRIPT_RESOURCE (Pass 85 Finding 3)", () => {
    expect(WORKER_SCRIPT_RESOURCE.description).toContain("?access=read");
    expect(WORKER_SCRIPT_RESOURCE.description).toContain("?access=edit");
    expect(WORKER_SCRIPT_RESOURCE.description).toContain("?access=admin");
    expect(WORKER_SCRIPT_RESOURCE.creationConfigurationDescription).toContain("edit access");
  });
});
