import { matchesResourceUrlPattern } from "@gadgets/workshop-shared/gatekeeper";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_OBSERVABILITY_RESOURCE,
  CLOUDFLARE_RESOURCES,
  WORKER_OBSERVABILITY_RESOURCE,
  WORKER_DEPLOY_RESOURCE,
  WORKER_SCRIPT_RESOURCE,
  accountObservabilityUrl,
  grantedResourcePatterns,
  scopesForResources,
  observabilitySubresourceId,
  parseObservabilityResourceUrl,
  parseObservabilitySubresourceId,
  parseWorkerScriptUrl,
  parseWorkerSubresourceId,
  workerDeployUrl,
  workerObservabilityUrl,
  workerScriptUrl,
  workerSubresourceId,
} from "../src/resources";
import { CF_CONNECTIONS } from "../src/metadata/routes";
import { BILLING_SCOPES, persistentScopesForResources } from "../src/oauth";

const WORKER_SCRIPT_SCOPES = CF_CONNECTIONS["worker-script"].scopes;
const WORKER_DEPLOY_SCOPES = CF_CONNECTIONS["worker-script-deploy"].scopes;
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
  ])("requests both observability scopes for $target", ({ patterns }) => {
    const scopes = ["workers-observability.read", "workers-scripts.metadata_read"];
    expect(scopesForResources(patterns)).toEqual(scopes);
    expect(persistentScopesForResources(patterns)).toEqual([...BILLING_SCOPES, ...scopes]);
  });

  it("asks only for telemetry when no resource is chosen", () => {
    expect(scopesForResources()).toEqual(["workers-observability.read", "workers-scripts.metadata_read"]);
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

describe("Cloudflare Worker resource", () => {
  const WORKER_ID = "a".repeat(32);

  it("asks for read access only", () => {
    expect(scopesForResources([WORKER_SCRIPT_RESOURCE.urlPattern]))
      .toEqual(["workers-scripts.metadata_read", "workers-scripts.content_read"]);
  });

  it("is granted only by both of its scopes", () => {
    for (const scope of WORKER_SCRIPT_SCOPES) expect(grantedResourcePatterns([scope])).toEqual([]);
    expect(grantedResourcePatterns([...WORKER_SCRIPT_SCOPES]))
      .toEqual([WORKER_SCRIPT_RESOURCE.urlPattern]);
  });

  it("asks to edit Workers only for a connection that deploys", () => {
    expect(scopesForResources([WORKER_DEPLOY_RESOURCE.urlPattern])).toEqual(WORKER_DEPLOY_SCOPES);
    expect(WORKER_SCRIPT_SCOPES).not.toContain("workers-scripts.edit");
    expect(grantedResourcePatterns([...WORKER_DEPLOY_SCOPES]))
      .toEqual([WORKER_SCRIPT_RESOURCE.urlPattern, WORKER_DEPLOY_RESOURCE.urlPattern]);
  });

  it("tells a connection that deploys from one that only reads", () => {
    const url = workerDeployUrl(ACCOUNT_ID, "api-worker");
    expect(parseWorkerScriptUrl(url))
      .toEqual({ accountId: ACCOUNT_ID, scriptName: "api-worker", canDeploy: true });
    const matching = (target: string) => CLOUDFLARE_RESOURCES
      .filter(({ urlPattern }) => matchesResourceUrlPattern(urlPattern, target)).map(({ id }) => id);
    expect(matching(url)).toEqual(["worker-script-deploy"]);
    expect(matching(workerScriptUrl(ACCOUNT_ID, "api-worker"))).toEqual(["worker-script"]);
  });

  it("decides whether a connection deploys from the path alone", () => {
    const read = workerScriptUrl(ACCOUNT_ID, "api-worker");
    const deploy = workerDeployUrl(ACCOUNT_ID, "api-worker");
    for (const extra of ["", "?a=1", "#a", "?x=/services/edit/api-worker/production", "#/services/edit/api-worker/production"]) {
      expect(parseWorkerScriptUrl(read + extra), extra).toMatchObject({ canDeploy: false });
      expect(parseWorkerScriptUrl(deploy + extra), extra).toMatchObject({ canDeploy: true });
    }
    expect(parseWorkerScriptUrl("not a URL")).toBeNull();
  });

  it("tells a Worker's URL from its observability URL", () => {
    const url = workerScriptUrl(ACCOUNT_ID, "api-worker");
    expect(parseWorkerScriptUrl(url))
      .toEqual({ accountId: ACCOUNT_ID, scriptName: "api-worker", canDeploy: false });
    expect(parseWorkerScriptUrl(workerObservabilityUrl(ACCOUNT_ID, "api-worker"))).toBeNull();
    expect(() => parseObservabilityResourceUrl(url)).toThrow("Unsupported");
  });

  it("round-trips its subresource IDs and refuses any other", () => {
    const versionId = "11111111-2222-3333-4444-555555555555";
    for (const disclosure of [
      { kind: "worker" }, { kind: "worker-version" }, { kind: "worker-source", versionId },
    ] as const) {
      const subresource = { accountId: ACCOUNT_ID, workerId: WORKER_ID, ...disclosure };
      expect(parseWorkerSubresourceId(workerSubresourceId(subresource))).toEqual(subresource);
    }
    for (const id of [
      `account/${ACCOUNT_ID}`,
      `account/${ACCOUNT_ID}/worker/api-worker`,
      `account/${ACCOUNT_ID}/secret/${WORKER_ID}`,
      `account/${ACCOUNT_ID}/worker/${WORKER_ID}/version/${versionId}`,
      `account/${ACCOUNT_ID}/worker-source/${WORKER_ID}`,
      `account/${ACCOUNT_ID}/worker-source/${WORKER_ID}/version/latest`,
      `account/${ACCOUNT_ID}/worker-source/${WORKER_ID}/secret/${versionId}`,
      `account/${ACCOUNT_ID}/worker-source/${WORKER_ID}/version/${versionId}/module/1`,
      `zone/${ACCOUNT_ID}/worker/${WORKER_ID}`,
      `account/${ACCOUNT_ID.toUpperCase()}/worker/${WORKER_ID}`,
    ]) {
      expect(() => parseWorkerSubresourceId(id), id).toThrow("Not a Cloudflare Worker subresource");
    }
  });
});
