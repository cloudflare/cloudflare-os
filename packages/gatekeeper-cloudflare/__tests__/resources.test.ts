import { describe, expect, it } from "vitest";
import {
  RESOURCES,
  ACCOUNT_OBSERVABILITY_RESOURCE,
  WORKER_OBSERVABILITY_RESOURCE,
  accountObservabilityUrl,
  grantedResourcePatterns,
  scopesForResources,
  observabilitySubresourceId,
  parseObservabilityResourceUrl,
  parseObservabilitySubresourceId,
  workerObservabilityUrl,
} from "../src/resources";
import { ACCOUNT_WORKERS_RESOURCE, WORKER_RESOURCE } from "../src/workers/resources";
import { BILLING_SCOPES, persistentScopesForResources } from "../src/oauth";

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
    expect(parseObservabilityResourceUrl(
      `${accountObservabilityUrl(ACCOUNT_ID)}/?time-window=1h#logs`,
    )).toEqual({ accountId: ACCOUNT_ID });
  });

  it("rejects lookalike dashboard URLs", () => {
    expect(() => parseObservabilityResourceUrl(
      "https://example.com/account-id/workers-and-pages/observability",
    )).toThrow("Unsupported Cloudflare observability URL");
    expect(() => parseObservabilityResourceUrl(
      "https://dash.cloudflare.com/account-id/workers/services/view/api/production/metrics",
    )).toThrow("Unsupported Cloudflare observability URL");
  });

  it("rejects malformed account IDs and URL encoding", () => {
    expect(() => accountObservabilityUrl("account-id")).toThrow("account ID");
    expect(() => parseObservabilityResourceUrl(
      "https://dash.cloudflare.com/%EA/workers-and-pages/observability",
    )).toThrow("Unsupported Cloudflare observability URL");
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
  it("keeps billing-only connections free of observability access", () => {
    expect(persistentScopesForResources([])).toEqual(BILLING_SCOPES);
    expect(scopesForResources([])).toEqual([]);
  });

  it.each([
    { target: "account", patterns: [ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern] },
    { target: "Worker", patterns: [WORKER_OBSERVABILITY_RESOURCE.urlPattern] },
    { target: "no resource, as in onboarding", patterns: undefined },
  ])("requests both observability scopes for $target", ({ patterns }) => {
    const scopes = ["workers-observability.read", "workers-scripts.metadata_read"];
    expect(scopesForResources(patterns)).toEqual(scopes);
    expect(persistentScopesForResources(patterns)).toEqual([...BILLING_SCOPES, ...scopes]);
  });

  it.each([
    { target: "account Workers", patterns: [ACCOUNT_WORKERS_RESOURCE.urlPattern] },
    { target: "one Worker", patterns: [WORKER_RESOURCE.urlPattern] },
  ])("adds edit access only for $target", ({ patterns }) => {
    expect(scopesForResources(patterns)).toEqual([
      "workers-observability.read", "workers-scripts.metadata_read", "workers-scripts.edit",
    ]);
  });

  it("grants the rollback types only with edit access", () => {
    const read = ["workers-observability.read", "workers-scripts.metadata_read"];
    const rollback = [ACCOUNT_WORKERS_RESOURCE.urlPattern, WORKER_RESOURCE.urlPattern];
    expect(grantedResourcePatterns(read)).not.toEqual(expect.arrayContaining(rollback));
    expect(grantedResourcePatterns([...read, "workers-scripts.edit"]))
      .toEqual(expect.arrayContaining(rollback));
    expect(grantedResourcePatterns(["workers-scripts.edit"])).toEqual([]);
  });

  it("lets a connection turn each type on by itself", () => {
    expect(RESOURCES.filter(({ grantable }) => !grantable)).toEqual([]);
  });

  it("rejects unknown resource patterns", () => {
    expect(() => scopesForResources(["https://example.com/*"]))
      .toThrow("Unsupported Cloudflare resource type");
  });

  it("grants both resource types with both scopes", () => {
    expect(grantedResourcePatterns(["workers-observability.read", "workers-scripts.metadata_read"]))
      .toEqual([
        ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern,
        WORKER_OBSERVABILITY_RESOURCE.urlPattern,
      ]);
  });

  it("retains only account observability for a legacy grant", () => {
    expect(grantedResourcePatterns(["workers-observability.read"]))
      .toEqual([ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern]);
  });

  it("grants neither resource type without an observability scope", () => {
    expect(grantedResourcePatterns([])).toEqual([]);
    expect(grantedResourcePatterns(BILLING_SCOPES)).toEqual([]);
    expect(grantedResourcePatterns(["workers-scripts.metadata_read"])).toEqual([]);
  });
});

it.each([ACCOUNT_WORKERS_RESOURCE, WORKER_RESOURCE])("says before $id is connected that it can change code", ({ description }) => {
  expect(description).toMatch(/with your approval, upload code .* choose which version is live/i);
});
