import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ALL_CLOUDFLARE_RESOURCES } from "../../src/resources.js";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const SCRIPT_NAME = "billing-worker";

async function seedOAuthUser(
  label: string,
  scopes: string[] = [
    "offline_access",
    "workers-observability.read",
    "workers-scripts.metadata_read",
    "workers-scripts.content_read",
  ],
): Promise<string> {
  const id = env.USER_ACCOUNT.idFromName(`prod-${label}`);
  await runInDurableObject(env.USER_ACCOUNT.get(id), (account, state) => {
    state.storage.kv.put("refreshToken", "refresh-prod");
    state.storage.kv.put("accessToken", {
      token: "oauth-prod-token",
      expires: Date.now() + 3_600_000,
    });
    state.storage.kv.put("grantedScopes", scopes);
    state.storage.kv.put("identity", {
      id: "cf-user-1",
      email: "dev@example.com",
      displayName: "dev@example.com",
    });
    void account;
  });
  return id.toString();
}

describe("Cloudflare production platform gatekeepers (workerd) — responseProjection read-only inspection", () => {
  it("routes all 3 resource URLs through getGatekeeperClassFor with valid types, describe, and fail-closed observer checks", async () => {
    const userObjectId = await seedOAuthUser("all-gatekeepers");
    const hooks = env.TEST_HOOKS.getByName("prod-all-gatekeepers");

    const res = await hooks.inspectAllProductionGatekeepers(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      workerName: SCRIPT_NAME,
    });

    expect(res.entries).toHaveLength(ALL_CLOUDFLARE_RESOURCES.length);
    expect(res.entries.map((e) => e.resourceId)).toEqual(ALL_CLOUDFLARE_RESOURCES.map((r) => r.id));
    for (const entry of res.entries) {
      expect(entry.describedUrl).toBeTruthy();
      expect(entry.title.length).toBeGreaterThan(0);
      expect(entry.suggestedBindingName.length).toBeGreaterThan(0);
      expect(entry.typesLength).toBeGreaterThan(100);
      if (entry.resourceId === "worker-script") {
        expect(entry.observerAllowed).toEqual(["obs-1"]);
        expect(entry.observerError).toBeNull();
      } else {
        expect(entry.observerAllowed).toEqual([]);
        expect(entry.observerError).toContain("503");
      }
    }
  });

  it("starts all 3 configurator UIs and lists accounts using Cloudflare OAuth", async () => {
    const userObjectId = await seedOAuthUser("configurators");
    const hooks = env.TEST_HOOKS.getByName("prod-configurators");

    const res = await hooks.inspectAllConfigurators(userObjectId, ACCOUNT_ID);
    expect(res.frames).toHaveLength(ALL_CLOUDFLARE_RESOURCES.length);
    for (const frame of res.frames) {
      expect(frame.htmlLength).toBeGreaterThan(200);
      expect(frame.accountsCount).toBe(1);
    }
  });

  it("elevates Cloudflare OAuth scopes incrementally from Observability to Workers Deploy while preserving partial scopes", async () => {
    const userObjectId = await seedOAuthUser("oauth-elevate", [
      "offline_access",
      "workers-observability.read",
    ]);
    const hooks = env.TEST_HOOKS.getByName("prod-oauth-elevate");

    const res = await hooks.runOAuthScopeElevationScenario(userObjectId);
    expect(res.obsAlreadyGranted).toBe(true);
    expect(res.hasElevateUrl).toBe(true);
    expect(res.requestedScopes).toContain("workers-observability.read");
    expect(res.requestedScopes).toContain("workers-scripts.metadata_read");
    expect(res.requestedScopes).toContain("workers-scripts.content_read");
    expect(res.requestedScopes).not.toContain("workers-scripts.edit");
    expect(res.partialScopePreserved).toBe(true);
  });

  it("reads settings, version details, deployments, and script content while omitting sensitive secret binding values", async () => {
    const userObjectId = await seedOAuthUser("read-projection");
    const hooks = env.TEST_HOOKS.getByName("prod-read-projection");

    const res = await hooks.runWorkerReadAndProjectionScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    const pinnedWorkerId = "worker-uuid-1234";
    const v1 = "00000001-0001-4000-8000-000000000001";
    const metaSub = `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}`;
    const contentSub = `account/${ACCOUNT_ID}/worker-content/${pinnedWorkerId}`;
    const legacyContentSub = `account/${ACCOUNT_ID}/worker-legacy-content/${pinnedWorkerId}`;

    const versionSub = `account/${ACCOUNT_ID}/worker-version/${pinnedWorkerId}`;
    const legacyVersionSub = `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/legacy-version/${v1}`;
    const legacyVersionContentSub = `account/${ACCOUNT_ID}/worker-content/${pinnedWorkerId}/legacy-version/${v1}`;

    expect(res.settingsScriptName).toBe(SCRIPT_NAME);
    expect(res.settingsCompatDate).toBe("2026-01-15");
    expect(res.settingsObservabilityEnabled).toBe(true);
    expect(res.settingsLogsEnabled).toBe(false);
    expect(res.assetsOnlyLatestFormat).toBe("empty");
    expect(res.assetsOnlyLatestModules).toBe(0);
    expect(res.versionMismatchError).toContain("mismatched version");
    expect(res.versionMismatchError).not.toContain("00000002-0002-4000-8000-000000000002");
    expect(res.modern500NoFallbackError).toContain("10000");
    expect(res.malformedModuleError).toMatch(/malformed Worker version module entry/i);
    expect(res.raw404WithVersionsError).toContain("has uploaded versions, but script content download returned 404");
    expect(res.raw404VersionsUnavailableError).toContain("version history could not be read");
    expect(res.empty204VersionsUnavailableSubresources).toEqual([[legacyContentSub]]);
    expect(res.empty204Versions500Format).toBe("empty");
    expect(res.empty204Versions500Subresources).toEqual([[legacyContentSub]]);
    expect(res.raw404LegacyOmittedItemsFormat).toBe("empty");
    expect(res.raw404LegacyOmittedItemsSubresources).toEqual([[metaSub]]);
    expect(res.empty204LegacyOmittedItemsFormat).toBe("empty");
    expect(res.empty204LegacyOmittedItemsSubresources).toEqual([[metaSub]]);
    expect(res.deploymentsQuerySeen).toContain("since=2026-01-01T00%3A00%3A00Z");
    expect(res.deploymentsQuerySeen).toContain("until=2026-01-31T23%3A59%3A59Z");
    expect(res.deploymentsQuerySeen).toContain("page=2");
    expect(res.deploymentsQuerySeen).toContain("per_page=25");
    expect(res.deploymentsInvalidRangeError).toContain("must not be later than until");
    expect(res.deploymentsInvalidPerPageError).toContain("between 1 and 100");
    expect(res.readOnly10023Error).toContain("workers-scripts.metadata_read");
    expect(res.readOnly10023Error).toContain("workers-scripts.content_read");
    expect(res.readOnly10023Error).toContain("user role");
    expect(res.readOnly10023Error).not.toContain("Workers Scripts Write");
    expect(res.readOnly10023Error).not.toContain("Workers Admin");
    expect(res.readOnly10023Error).not.toContain("workers-scripts.edit");
    expect(res.readOnly10023Error).not.toContain("workers-scripts.admin");
    expect(res.latestOmittedModulesError).toContain("did not return readable module source");
    expect(res.latestInvalidIdError).toContain("valid version UUID");
    expect(res.largeVersionTotalBytes).toBe(820 * 1024);
    expect(res.legacyOmittedIdText).toBe("export default 'legacy-no-id';");
    expect(res.legacyOmittedIdSubresources).toEqual([[legacyVersionContentSub]]);
    expect(res.legacyBadIdError).toContain("mismatched legacy version");
    expect(res.filteredVersionIds).toEqual([v1]);
    expect(res.blankVersionIdError).toContain("non-empty Worker UUID");
    expect(res.whitespaceVersionIdError).toContain("non-empty Worker UUID");
    expect(res.settingsBindings).toEqual([
      { name: "KV_STORE", type: "kv_namespace" },
      { name: "STRIPE_API_KEY", type: "secret_text" },
    ]);
    expect(res.settingsJson).not.toContain("sk_live_");
    expect(res.versionDetailBindings).toEqual([
      { name: "KV_STORE", type: "kv_namespace" },
      { name: "STRIPE_API_KEY", type: "secret_text" },
    ]);
    expect(res.versionDetailJson).not.toContain("sk_live_");
    expect(res.subdomainEnabled).toBe(true);
    expect(res.subdomainPreviewsEnabled).toBe(false);
    expect(res.subdomainPreviewUrlSuffix).toBe(`-${SCRIPT_NAME}.example.workers.dev`);
    expect(res.versionsCount).toBe(1);
    expect(res.deploymentsCount).toBe(1);
    expect(res.contentFormat).toBe("multipart");
    expect(res.contentModules).toBe(2);
    expect(res.binaryOmitted).toBe(true);
    expect(res.inspectionSubresources).toEqual([
      [metaSub], // getSettings
      [metaSub], // getSubdomain
      [metaSub], // listVersions
      [legacyVersionSub, versionSub], // getVersion
      [metaSub], // listDeployments
      [contentSub], // getScriptContent
    ]);
    expect(res.historicalIncludeParam).toBe("modules");
    expect(res.historicalContentText).toContain("new Response('v1')");
    expect(res.historicalSubresources).toEqual([[contentSub]]);
    expect(res.singleFileFormat).toBe("javascript");
    expect(res.singleFileContent).toContain("addEventListener(\"fetch\"");
    expect(res.singleFileSubresources).toEqual([[legacyContentSub]]);
    expect(res.emptyFormat).toBe("empty");
    expect(res.emptyTotalBytes).toBe(0);
    expect(res.empty404Subresources).toEqual([[metaSub]]);
    expect(res.empty204Format).toBe("empty");
    expect(res.empty204TotalBytes).toBe(0);
    expect(res.empty204Subresources).toEqual([[metaSub]]);
    expect(res.legacyOnlyVersionId).toBe(v1);
    expect(res.legacyOnlyVersionBindings).toEqual([{ name: "KV_STORE", type: "kv_namespace" }]);
    expect(res.legacyOnlyVersionSubresources).toEqual([[legacyVersionSub]]);
    expect(res.modernOnlyVersionBindings).toEqual([
      { name: "KV_STORE", type: "kv_namespace" },
      { name: "STRIPE_API_KEY", type: "secret_text" },
    ]);
    expect(res.modernOnlyVersionJson).not.toContain("sk_live_");
    expect(res.modernOnlyVersionSubresources).toEqual([[versionSub]]);
    expect(res.routing404Error).toContain("7003");
    expect(res.mergedCompatFlags).toEqual(["nodejs_compat"]);
    expect(JSON.parse(res.mergedRuntimeLimitsJson)).toEqual({ cpu_ms: 100, subrequests: 1000 });
    expect(res.unknownSubdomainEnabled).toBeNull();
    expect(res.unknownSubdomainPreviewsEnabled).toBeNull();
    expect(res.deniedError).toContain("Observer access denied");
    expect(res.invalidRpcError).toBeTruthy();
    expect(res.identityMismatchError).toContain("no longer matches its pinned identity");
    expect(res.identityMismatchError).not.toContain("other-secret-worker-id");
    expect(res.identityMismatchError).not.toContain("other-secret-worker-name");
    expect(res.historicalIdentityMismatchError).toContain("no longer matches its pinned identity");
    expect(res.historicalIdentityMismatchError).not.toContain("other-secret-worker-id");
    expect(res.getVersionIdentityMismatchError).toContain("no longer matches its pinned identity");
    expect(res.getVersionIdentityMismatchError).not.toContain("other-secret-worker-id");
    expect(res.obsShorthandObsEnabled).toBe(true);
    expect(res.obsShorthandLogsEnabled).toBe(true);
    expect(res.obsLogsExplicitOffObsEnabled).toBe(true);
    expect(res.obsLogsExplicitOffLogsEnabled).toBe(false);
    expect(res.logpushOnlyObsEnabled).toBeUndefined();
    expect(res.logpushOnlyLogsEnabled).toBeUndefined();
  });

  it("verifies real Worker Script observer access for metadata, source content, version detail, and 503 failure", async () => {
    const ownerId = await seedOAuthUser("obs-owner");
    const fullId = await seedOAuthUser("obs-full");
    const metaOnlyId = await seedOAuthUser("obs-meta-only", [
      "offline_access",
      "workers-observability.read",
      "workers-scripts.metadata_read",
    ]);
    const versionDeniedId = await seedOAuthUser("obs-version-denied");
    const modulesDeniedId = await seedOAuthUser("obs-modules-denied");
    const transientId = await seedOAuthUser("obs-transient-503");
    const hooks = env.TEST_HOOKS.getByName("prod-worker-observer-verify");
    const res = await hooks.verifyWorkerObserverAccessScenario(
      ownerId,
      fullId,
      metaOnlyId,
      versionDeniedId,
      modulesDeniedId,
      transientId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
    );
    expect(res.fullResult).toEqual({
      meta: ["obs-full"],
      content: ["obs-full"],
      version: ["obs-full"],
    });
    expect(res.directLegacyListNoIdResult).toEqual({
      legacyVersion: ["obs-full"],
      legacyVersionContent: ["obs-full"],
    });
    expect(res.metaOnlyResult).toEqual({
      meta: ["obs-meta"],
      version: ["obs-meta"],
      legacyVersion: ["obs-meta"],
      content: [],
      legacyVersionContent: [],
    });
    expect(res.versionDeniedResult).toEqual({
      meta: ["obs-vdeny"],
      version: [],
      content: [],
      legacyContent: [],
    });
    expect(res.modulesDeniedResult).toEqual({
      meta: ["obs-mod-deny"],
      version: ["obs-mod-deny"],
      content: [],
      legacyVersionContent: [],
    });
    expect(res.transientError).toContain("Indeterminate Cloudflare observer probe error");
    expect(res.indeterminateLegacy404Error).toContain("Indeterminate Cloudflare observer probe error");
  });

  it("paginates Worker Script search through the production configurator RPC when page 1 is short", async () => {
    const userObjectId = await seedOAuthUser("prod-worker-search");
    const hooks = env.TEST_HOOKS.getByName("prod-worker-search");
    const res = await hooks.inspectWorkerScriptSearchPaginationScenario(userObjectId, ACCOUNT_ID);
    expect(res.pagesSeen).toEqual([1, 1, 2]);
    expect(res.seenPerPages).toEqual([25, 12, 12]);
    expect(res.matches).toEqual([
      { value: "target-billing-worker", title: "target-billing-worker", subtitle: "2026-01-03T00:00:00Z" },
    ]);
  });

  it("surfaces exact Worker name matches beyond 100+ substring matches via direct lookup and reserved-slot pagination (Pass 3 Finding 2)", async () => {
    const userObjectId = await seedOAuthUser("prod-worker-exact-search");
    const hooks = env.TEST_HOOKS.getByName("prod-worker-exact-search");
    const res = await hooks.inspectWorkerScriptExactMatchSearchScenario(userObjectId, ACCOUNT_ID);
    expect(res.direct).toEqual({
      directLookupHits: 1,
      pagesSeen: [1, 2, 3, 4],
      count: 100,
      firstValue: "api",
      containsExact: true,
    });
    expect(res.fallbackReservedSlot).toEqual({
      directLookupHits: 1,
      pagesSeen: [1, 2, 3, 4, 5, 6],
      count: 100,
      firstValue: "api",
      containsExact: true,
    });
    expect(res.directSurvivesList503).toEqual({
      directLookupHits: 1,
      pagesSeen: [1],
      count: 1,
      firstValue: "api",
      containsExact: true,
    });
  });

  it("refuses minting Worker Script gatekeeper if a 401 refresh narrows scopes below Workers Editor", async () => {
    const userObjectId = await seedOAuthUser("prod-mint-narrow");
    const hooks = env.TEST_HOOKS.getByName("prod-mint-narrow");
    const res = await hooks.verifyMintNarrowedScopeRefusalScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.threw).toBe(true);
    expect(res.error).toContain("Workers Read permission");
  });

  it("fails closed in CloudflareVerifier when collaborator token refresh fails transiently", async () => {
    const id = env.USER_ACCOUNT.idFromName("prod-verifier-refresh-fail");
    await runInDurableObject(env.USER_ACCOUNT.get(id), (account, state) => {
      state.storage.kv.put("refreshToken", "refresh-transient");
      state.storage.kv.put("accessToken", {
        token: "expired-token",
        expires: Date.now() - 10_000,
      });
      state.storage.kv.put("grantedScopes", ["offline_access", "workers-observability.read"]);
      void account;
    });

    const hooks = env.TEST_HOOKS.getByName("prod-verifier-refresh-fail");
    const res = await hooks.testVerifierRefreshFailure(id.toString(), [ACCOUNT_ID]);
    expect(res.threw).toBe(true);
    expect(res.error).toMatch(/Could not refresh Cloudflare credentials|refresh/i);
  });

  it("restarts the whole observer batch when a mid-batch token refresh narrows scopes (Finding #7)", async () => {
    const userObjectId = await seedOAuthUser("prod-batch-narrow");
    const hooks = env.TEST_HOOKS.getByName("prod-batch-narrow");
    const res = await hooks.verifyBatchNarrowingFenceScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.initial).toEqual([true]);
    expect(res.batch).toEqual([false, true]);
  });

  it("keeps worker-script unadvertised for metadata-only accounts while allowing metadata-only observer verification (Finding #4)", async () => {
    const userObjectId = await seedOAuthUser("prod-meta-advertise", [
      "offline_access",
      "workers-observability.read",
      "workers-scripts.metadata_read",
    ]);
    const hooks = env.TEST_HOOKS.getByName("prod-meta-advertise");
    const res = await hooks.verifyMetadataOnlyAdvertisingScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.advertisedPatterns).not.toContain(
      "https://dash.cloudflare.com/:accountId/workers/services/view/:scriptName",
    );
    expect(res.reconnectScopes).toContain("workers-scripts.metadata_read");
    expect(res.reconnectScopes).not.toContain("workers-scripts.content_read");
    expect(res.ensureNeedsReconnect).toBe(true);
    expect(res.mintError).toContain("Workers Read permission");
    expect(res.observerVerdicts).toEqual([true, false]);
  });
});
