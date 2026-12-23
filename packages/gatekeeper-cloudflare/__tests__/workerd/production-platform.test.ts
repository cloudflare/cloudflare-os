import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ALL_CLOUDFLARE_RESOURCES } from "../../src/resources.js";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const OTHER_ACCOUNT_ID = "fedcba9876543210fedcba9876543210";
const SCRIPT_NAME = "billing-worker";

async function seedOAuthUser(
  label: string,
  scopes: string[] = [
    "offline_access",
    "workers-observability.read",
    "workers-scripts.metadata_read",
    "workers-scripts.content_read",
    "workers-scripts.edit",
    "workers-scripts.admin",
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
    expect(res.hasEditorElevateUrl).toBe(true);
    expect(res.editorRequestedScopes).toContain("workers-observability.read");
    expect(res.editorRequestedScopes).toContain("workers-scripts.metadata_read");
    expect(res.editorRequestedScopes).toContain("workers-scripts.edit");
    expect(res.editorRequestedScopes).not.toContain("workers-scripts.admin");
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

    const legacyVersionSub = `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/legacy-version-exact/${v1}`;
    const legacyVersionContentSub = `account/${ACCOUNT_ID}/worker-content/${pinnedWorkerId}/legacy-version-exact/${v1}`;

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
    expect(res.raw404LegacyOmittedItemsError).toContain("version history could not be read");
    expect(res.empty204LegacyOmittedItemsFormat).toBe("empty");
    expect(res.empty204LegacyOmittedItemsSubresources).toEqual([[legacyContentSub]]);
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
    expect(res.blankVersionIdError).toContain("non-empty Worker version UUID");
    expect(res.whitespaceVersionIdError).toContain("non-empty Worker version UUID");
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
      [legacyVersionSub, `${metaSub}/version/${v1}`], // getVersion
      [metaSub], // listDeployments
      [`${contentSub}/version/${v1}`], // getScriptContent
    ]);
    expect(res.historicalIncludeParam).toBe("modules,sourcemaps");
    expect(res.historicalContentText).toContain("new Response('v1')");
    expect(res.historicalSubresources).toEqual([[`${contentSub}/version/${v1}`]]);
    expect(res.singleFileFormat).toBe("javascript");
    expect(res.singleFileContent).toContain("addEventListener(\"fetch\"");
    expect(res.singleFileSubresources).toEqual([[legacyContentSub]]);
    expect(res.emptyFormat).toBe("empty");
    expect(res.emptyTotalBytes).toBe(0);
    expect(res.empty404Subresources).toEqual([[metaSub, `account/${ACCOUNT_ID}/worker-versions/${pinnedWorkerId}`]]);
    expect(res.empty204Format).toBe("empty");
    expect(res.empty204TotalBytes).toBe(0);
    expect(res.empty204Subresources).toEqual([[metaSub, `account/${ACCOUNT_ID}/worker-versions/${pinnedWorkerId}`]]);
    expect(res.legacyOnlyVersionId).toBe(v1);
    expect(res.legacyOnlyVersionBindings).toEqual([{ name: "KV_STORE", type: "kv_namespace" }]);
    expect(res.legacyOnlyVersionSubresources).toEqual([[legacyVersionSub]]);
    expect(res.modernOnlyVersionBindings).toEqual([
      { name: "KV_STORE", type: "kv_namespace" },
      { name: "STRIPE_API_KEY", type: "secret_text" },
    ]);
    expect(res.modernOnlyVersionJson).not.toContain("sk_live_");
      expect(res.modernOnlyVersionSubresources).toEqual([[`${metaSub}/version/${v1}`]]);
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
    expect(res.obsMixedDisabledObsEnabled).toBe(false);
    expect(res.obsMixedDisabledLogsEnabled).toBe(false);
    expect(res.obsWorkerFallbackObsEnabled).toBe(true);
    expect(res.obsWorkerFallbackLogsEnabled).toBe(false);
    expect(res.largeUploadReturnKeys).toEqual(["scriptName", "versionId"]);
    expect(res.largeUploadDescSize).toBeLessThanOrEqual(28 * 1024);
  });

  it("executes Workers Deploy reads, upload tiers, canary deploy/rollback, and destructive delete end-to-end", async () => {
    const userObjectId = await seedOAuthUser("workers-deploy-e2e");
    const hooks = env.TEST_HOOKS.getByName("workers-deploy-e2e");
    const res = await hooks.runWorkersDeployScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    expect(res.settingsCompatDate).toBe("2026-01-15");
    expect(res.settingsBindingsCount).toBe(2);
    expect(res.subdomainEnabled).toBe(true);
    expect(res.subdomainPreviewsEnabled).toBe(false);
    expect(res.versionsCount).toBe(1);
    expect(res.versionBindingsCount).toBe(2);
    expect(res.deploymentsCount).toBe(1);
    const pinnedWorkerId = "worker-uuid-1234";
    const v1 = "00000001-0001-4000-8000-000000000001";
    const v2 = "00000002-0002-4000-8000-000000000002";
    expect(res.obsSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker-content/${pinnedWorkerId}/version/${v1}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/legacy-version-exact/${v1}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/version/${v1}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/version/${v1}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/legacy-version-exact/${v1}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/version/${v2}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/legacy-version-exact/${v2}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/version/${v1}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/version/${v2}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/version/${v1}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}`,
    ]);
    // Code-only upload auto-approved when previews disabled; preserves inherited bindings + limits
    expect(res.codeUploadTag).toBe("worker.version.upload");
    expect(res.codeUploadAutoApprovable).toBe(true);
    expect(res.uploadedKeepBindings).toEqual(["secret_text", "secret_key", "plain_text", "json", "kv_namespace"]);
    expect(res.uploadedLimits).toEqual({ cpu_ms: 50 });
    expect(res.uploadedModuleText).toContain('Response("v2")');
    // Config-change upload escalates to manual approval; reject releases staged blobs
    expect(res.cfgUploadTag).toBe("worker.version.upload_config");
    expect(res.cfgUploadAutoApprovable).toBe(false);
    expect(res.filesAfterRejectCount).toBe(0);
    // Canary deploy + rollback
    expect(res.deployAutoApprovable).toBe(false);
    expect(res.rollbackAutoApprovable).toBe(false);
    expect(res.deployBodiesCount).toBe(2);
    // Destructive actions require manual approval
    expect(res.delScriptAutoApprovable).toBe(false);
    expect(res.delScriptDescription).toMatch(/Durable Object namespaces it owns and their stored data/i);
    expect(res.scriptDeleted).toBe(true);
  });

  it("enforces single-pending-mutation guard, live drift detection, stale blob expiry, and fail-closed preview gate", async () => {
    const userObjectId = await seedOAuthUser("workers-guard-drift");
    const hooks = env.TEST_HOOKS.getByName("workers-guard-drift");
    const res = await hooks.runGuardDriftAndExpiryScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    expect(res.secondPendingError).toMatch(/pending/i);
    expect(res.driftError).toMatch(/latest version changed/i);
    expect(res.filesAfterDriftFailCount).toBe(0);
    expect(res.filesBeforeBackdateCount).toBeGreaterThan(0);
    expect(res.filesAfterStagedSweepCount).toBe(res.filesBeforeBackdateCount);
    expect(res.filesAfterStagedApprovedCount).toBe(0);
    expect(res.previewUploadAutoApprovable).toBe(false);
    expect(res.raceSucceededCount).toBe(1);
    expect(res.actionsAddedByRace).toBe(1);
    expect(res.raceErrors).toHaveLength(1);
    expect(res.raceErrors[0]).toMatch(/pending/i);
    expect(res.setSubdomainUnknownBaselineErr).toMatch(/latest version could not be verified/i);
    expect(res.deleteScriptUnknownBaselineErr).toMatch(/latest version could not be verified/i);
    expect(res.actionsAddedOnUnknownBaseline).toBe(0);
    expect(res.transientSubdomain404Err).toMatch(/7003|route/i);
    expect(res.transientSubdomain404Err).not.toMatch(/no uploaded script version yet/i);
    expect(res.subdomainPostAttempts).toBe(2);
  });

  it("supports creatable worker-script end-to-end: createResource, pending guards, applyCreation, and 0-version upload", async () => {
    const adminUser = await seedOAuthUser("create-admin");
    const otherAdminUser = await seedOAuthUser("create-other-admin");
    const editorOnlyUser = await seedOAuthUser("create-editor", [
      "offline_access",
      "workers-observability.read",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("workers-create-e2e");
    const res = await hooks.runWorkerCreationScenario(adminUser, otherAdminUser, editorOnlyUser, {
      accountId: ACCOUNT_ID,
      otherAccountId: OTHER_ACCOUNT_ID,
      scriptName: "brand-new-worker",
    });

    expect(res.invalidNameError).toBeTruthy();
    expect(res.createAutoApprovable).toBe(false);
    expect(res.pendingUrl).toBe("https://dash.cloudflare.com/workers-and-pages");
    expect(res.pendingReadError).toMatch(/has not been created yet/i);
    expect(res.pendingApplyError).toMatch(/has not been created yet/i);
    expect(res.queuedOnPendingAutoApprovable).toBe(false);
    expect(res.queuedOnPendingMentionsDefaultCompat).toBe(true);
    expect(res.editorOnlyError).toMatch(/Workers Admin|workers-scripts:admin/i);
    expect(res.editorAdminGrantUrl).toBeTruthy();
    expect(JSON.parse(res.createdBodyJson)).toEqual({
      name: "brand-new-worker",
      subdomain: { enabled: false, previews_enabled: false },
    });
    expect(res.resourceUrl).toBe(
      `https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/brand-new-worker?access=edit`,
    );
    expect(res.replayUrl).toBe(res.resourceUrl);
    expect(res.diffApproverError).toMatch(/another Cloudflare connection/i);
    expect(res.diffAccountError).toMatch(/already created in Cloudflare account/i);
    expect(res.boundDescUrl).toBe(
      `https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/brand-new-worker?access=edit`,
    );
    expect(res.postBindAutoApprovable).toBe(false);
    expect(res.uploadedOnNewWorker).toBe(true);
    expect(res.uploadedOnNewWorkerCount).toBe(2);
    expect(res.ambiguous500Posts).toBe(1);
    expect(res.ambiguous500Error).toMatch(/ambiguous outcome/i);
    expect(res.ambiguous500ReplayError).toMatch(/previously ended with an ambiguous outcome/i);
  });

  it("merges modern version bindings, allows chained deploy on uploadVersionAwaitDecision, and renews durable mutation leases", async () => {
    const userObjectId = await seedOAuthUser("workers-r2");
    const hooks = env.TEST_HOOKS.getByName("workers-r2");
    const res = await hooks.runRound2RegressionScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    expect(res.keepBindings).toContain("r2_bucket");
    expect(res.unionAutoApproved).toBe(true);
    expect(res.failClosedAuto).toBe(false);
    expect(res.chainedDeployOk.uploadTag).toBe("worker.version.upload_config");
    expect(res.chainedDeployOk.depVersions).toBe(true);
    expect(res.lockEvents).toEqual(["first-start", "first-end", "second-start", "second-end"]);
  });

  it("covers PR #1451 Round-3 regressions: pinned modern limits, opaque provisional handles, legacy missing-id, and omitted secrets", async () => {
    const adminUser = await seedOAuthUser("workers-r3-admin");
    const editorUser = await seedOAuthUser("workers-r3-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("workers-r3");
    const res = await hooks.runRound3RegressionsScenario(adminUser, editorUser, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    expect(res.limitsAutoApproved).toBe(true);
    expect(res.carriedLimits).toEqual({ cpu_ms: 50 });
    expect(res.historyHasPreviewLeak).toBe(false);
    expect(res.listedPendingFirst).toBe(true);
    expect(res.detailId).toMatch(/^prov:ver:[0-9a-f-]{36}$/i);
    expect(res.detailCompatDate).toBe("2026-02-01");
    expect(res.contentText).toBe("export default 'pending-r3';");
    expect(res.depReturnedHandle).toBe(true);
    expect(res.depCardHasUuid).toBe(false);
    expect(res.depCardHasHandle).toBe(true);
    expect(res.deployedVersions).toEqual([{ version_id: "00000002-0002-4000-8000-000000000002", percentage: 100 }]);
    expect(res.rbReturnedHandle).toBe(true);
    expect(res.rbCardHasUuid).toBe(false);
    expect(res.rbCardHasHandle).toBe(true);
    expect(res.handlesDistinct).toBe(true);
    expect(res.crossErr).toMatch(/not an active upload/i);
    expect(res.missingIdErr).toMatch(/latest version could not be verified/i);
    expect(res.missingSecretsErr).toMatch(/Workers Admin permission/i);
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
    expect(res.expiredPinned404).toEqual({
      modernVersion: [],
      modernContent: [],
      legacyVersion: ["obs-full"],
      legacyVersionContent: ["obs-full"],
      legacyVersionExact: [],
      legacyVersionContentExact: [],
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
    expect(res.error).toContain("Workers Read or Editor permission");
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
    expect(res.reconnectScopes).not.toContain("workers-scripts.edit");
    expect(res.ensureNeedsReconnect).toBe(true);
    expect(res.mintError).toContain("Workers Read or Editor permission");
    expect(res.observerVerdicts).toEqual([true, false]);
  });

  it("handles read-only worker connections, containers carry-forward, staged inherited binding projection + observer checks, and local rejection of unresolved handles (Pass 2)", async () => {
    const readOnlyUserId = await seedOAuthUser("pass2-ro", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
    ]);
    const editorUserId = await seedOAuthUser("pass2-ed", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const observerUserId = await seedOAuthUser("pass2-obs", [
      "offline_access",
      "workers-scripts.metadata_read",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass2-regressions");
    const res = await hooks.runPass2RegressionsScenario(
      readOnlyUserId,
      editorUserId,
      observerUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
    );

    // Finding 1 + Pass 3 Finding 5: read-only connection reads succeed, hides upload pre-approval, refuses mutations
    expect(res.readOnlyRes.minted).toBe(true);
    expect(res.readOnlyRes.roAutoApprovable).toEqual([]);
    expect(res.readOnlyRes.settingsName).toBe(SCRIPT_NAME);
    expect(res.readOnlyRes.versionsCount).toBe(1);
    expect(res.readOnlyRes.contentText).toContain("export default");
    expect(res.readOnlyRes.stagedCount).toBe(0);
    for (const err of Object.values(res.readOnlyRes.mutationErrors)) {
      expect(err).toContain("Workers Editor permission");
    }

    // Pass 3 Finding 5: Editor connection advertises upload pre-approval on bound Worker only (not pending creation)
    expect(res.edRes.edAutoApprovable.length).toBeGreaterThan(0);
    expect(res.edRes.pendingAutoApprovable).toEqual([]);

    // Finding 2: containers preserved on code-only upload
    expect(res.edRes.uploadedContainers).toEqual([{ class_name: "Sandbox" }]);

    // Finding 4: staged getVersion projects inherited R2 binding summary and passes observer checks before & after apply
    expect(res.edRes.detailBeforeBindings).toEqual([{ name: "BUCKET", type: "r2_bucket" }]);
    expect(res.edRes.detailAfterBindings).toEqual([{ name: "BUCKET", type: "r2_bucket" }]);
    expect(res.edRes.obsBeforeSubresources.some((s) => s.includes("/version/"))).toBe(true);
    expect(res.edRes.obsBeforeOk.every(Boolean)).toBe(true);
    expect(res.edRes.obsAfterOk.every(Boolean)).toBe(true);

    // Finding 5: rejected & foreign provisional handles fail locally with 0 upstream requests
    expect(res.edRes.upstreamRequestsAfterReject).toBe(0);
    for (const err of Object.values(res.edRes.localHandleErrors)) {
      expect(err).toMatch(/has not been created yet/i);
    }
  });

  it("preserves keep_assets with explicit assets binding, authorizes versionless first staged upload content under Worker container, and exposes separate Editor/Admin configurator checks (Pass 4)", async () => {
    const readOnlyUserId = await seedOAuthUser("pass4-ro", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
    ]);
    const editorUserId = await seedOAuthUser("pass4-ed", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const adminUserId = await seedOAuthUser("pass4-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const metaOnlyCollabId = await seedOAuthUser("pass4-meta-only", [
      "offline_access",
      "workers-scripts.metadata_read",
    ]);
    const noScriptCollabId = await seedOAuthUser("pass4-no-script", [
      "offline_access",
      "workers-observability.read",
    ]);

    const hooks = env.TEST_HOOKS.getByName("pass4-regressions");
    const res = await hooks.runPass4RegressionsScenario(
      readOnlyUserId,
      editorUserId,
      adminUserId,
      metaOnlyCollabId,
      noScriptCollabId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
    );

    // Finding 4: configurator RPC distinguishes Editor vs Admin access
    expect(res.configuratorAccess).toEqual({
      readOnly: { editor: false, admin: false },
      editor: { editor: true, admin: false },
      admin: { editor: true, admin: true },
    });

    // Finding 1: explicit `assets` binding preserves `keep_assets: true`
    expect(res.assetsUploadKeepAssets).toBe(true);
    expect(res.assetsUploadBindings).toEqual([
      { name: "ASSETS", type: "assets" },
      { name: "CFG", type: "plain_text", text: "v2" },
    ]);

    // Finding 3: versionless first staged upload content authorizes under Worker container,
    // while post-apply provider-fetched content retains source-content observer checks
    expect(res.v0Res.stagedText).toBe("export default 'first-v0';");
    expect(res.v0Res.stagedSubresources.every((s) => !s.includes("/worker-content/"))).toBe(true);
    expect(res.v0Res.stagedAccess.readOnly.every(Boolean)).toBe(true);
    expect(res.v0Res.stagedAccess.metaOnly.every(Boolean)).toBe(true);
    expect(res.v0Res.stagedAccess.noScript.every((ok) => !ok)).toBe(true);

    expect(res.v0Res.liveText).toBe("export default 'first-v0';");
    expect(res.v0Res.liveSubresources.some((s) => s.includes("/worker-content/"))).toBe(true);
    expect(res.v0Res.liveAccess.readOnly.every(Boolean)).toBe(true);
    expect(res.v0Res.liveAccess.metaOnly.every((ok) => !ok)).toBe(true);
    expect(res.v0Res.liveAccess.noScript.every((ok) => !ok)).toBe(true);
  });

  it("warns approvers about omitted live settings and matches undeployed version secret inventory at apply (Pass 5)", async () => {
    const adminUserId = await seedOAuthUser("pass5-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass5-regressions");
    const res = await hooks.runPass5RegressionsScenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Finding 1 / Pass 14 Finding 2: omitted live setting warns approver generically without leaking raw key names or values
    expect(res.pkgCardJson.autoApprovable).toBe(false);
    expect(res.pkgCardJson.descriptionJson).toContain("Omitted live settings");
    expect(res.pkgCardJson.descriptionJson).toContain("Some existing Worker settings cannot be carried forward by version upload and will be omitted");
    expect(res.pkgCardJson.descriptionJson).not.toContain("package_dependencies");
    expect(res.pkgCardJson.descriptionJson).toContain("will omit existing live Worker configuration");
    expect(res.pkgCardJson.descriptionJson).not.toContain("SECRET_INTERNAL_PKG");
    expect(res.pkgCardJson.descriptionJson).not.toContain("9.9.9-private");

    // Finding 2: undeployed version secret union matches at apply when unchanged, and rejects real drift
    expect(res.secretsRes.appliedWithoutDrift).toBe(true);
    expect(res.secretsRes.driftError).toMatch(/secrets changed after approval/i);
  });

  it("preserves latest-version runtime limits without resurrecting cleared /settings fields, resolves default getScriptContent to staged upload, and explains 0% deploy splits (Pass 6 / Pass 51 Finding 1)", async () => {
    const adminUserId = await seedOAuthUser("pass6-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass6-regressions");
    const res = await hooks.runPass6RegressionsScenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Pass 51 + Pass 98 Finding 1: verified 100%-deployed /settings preserves omitted runtime settings
    // (limits.subrequests, Smart Placement, cache_options) without resurrecting containers;
    // unverified /settings fails closed on code-only upload and honors explicit overrides.
    expect(res.disjointRes.autoApprovable).toBe(true);
    expect(res.disjointRes.uploadedLimits).toEqual({ cpu_ms: 50, subrequests: 100 });
    expect(res.disjointRes.uploadedPlacement).toEqual({ mode: "smart" });
    expect(res.disjointRes.uploadedCacheOptions).toEqual({ enabled: true });
    expect(res.disjointRes.resurrectedStaleFields).toEqual([]);
    expect(res.undeployedGapRes.codeOnlyErr).toMatch(/cache_options.*limits\.subrequests.*placement/);
    expect(res.undeployedGapRes.explicitLimits).toEqual({ cpu_ms: 50 });
    expect(res.undeployedGapRes.resurrectedFields).toEqual([]);
    expect(res.conflictRes.autoApprovable).toBe(true);
    expect(res.conflictRes.uploadedLimits).toEqual({ cpu_ms: 25 });

    // Finding 3: default getScriptContent() returns staged upload and enforces observer checks
    expect(res.stagedRes.defaultVersionId).toBe(res.stagedRes.pendingVersionId);
    expect(res.stagedRes.defaultText).toBe("export default 'staged-v2';");
    expect(res.stagedRes.explicitVersionId).toBe(res.stagedRes.pendingVersionId);
    expect(res.stagedRes.explicitText).toBe("export default 'staged-v2';");
    expect(res.stagedRes.obsCount).toBeGreaterThanOrEqual(2);
    expect(res.stagedRes.defaultMatchesExplicitSubresources).toBe(true);
    expect(res.stagedRes.deniedError).toMatch(/Observer access denied|access denied/i);

    // Finding 4: 0% split deploy card explains version-override exposure
    expect(res.stagedRes.deployCardJson).toContain("0% split exposure");
    expect(res.stagedRes.deployCardJson).toContain("no default traffic");
    expect(res.stagedRes.deployCardJson).toContain("version overrides");
  });

  it("fails closed on unverified secret inventories and preserves omitted pinned compatibility_flags (Pass 8)", async () => {
    const editorUserId = await seedOAuthUser("pass8-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const adminUserId = await seedOAuthUser("pass8-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass8-regressions");
    const res = await hooks.runPass8RegressionsScenario(editorUserId, adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Finding 1a: Editor binding edit rejected when pinned version bindings are unavailable despite /secrets: []
    expect(res.editorDeniedErr).toMatch(/Workers Admin|workers-scripts\.admin/i);
    // Finding 1b: Admin binding edit requires manual approval when secret inventory is unverified
    expect(res.adminUnverifiedRes.autoApprovable).toBe(false);
    // Finding 1c: Apply-time drift check fails closed if version details become unavailable after staging
    expect(res.applyDriftErr).toMatch(/secrets changed after approval/i);

    // Finding 2a: Code-only upload does not restore stale /settings compatibility_flags when pinned version omits them
    expect(res.flagsRes.codeOnlyAutoApprovable).toBe(true);
    expect(res.flagsRes.codeOnlyUploadedFlags).toEqual([]);
    // Finding 2b: Explicit compatibilityFlags override detects change and requires approval
    expect(res.flagsRes.explicitAutoApprovable).toBe(false);
    expect(res.flagsRes.explicitUploadedFlags).toEqual(["nodejs_compat"]);
  });

  it("rejects empty version details as unverified and refreshes 401 tokens during applyCreation with Admin scope check (Pass 9)", async () => {
    const editorUserId = await seedOAuthUser("pass9-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const adminUserId = await seedOAuthUser("pass9-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const narrowedAdminUserId = await seedOAuthUser("pass9-narrowed-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass9-regressions");
    const res = await hooks.runPass9RegressionsScenario(editorUserId, adminUserId, narrowedAdminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Finding 1: 200 { result: {} } without verified version id does not count as known runtime state
    expect(res.emptyVersionRes.codeOnlyAutoApprovable).toBe(false);
    expect(res.emptyVersionRes.bindingEditErr).toMatch(/Workers Admin|workers-scripts\.admin/i);

    // Finding 2a: applyCreation refreshes on HTTP 401 and retries with the new Admin bearer token
    expect(res.retryRefreshCalls).toBe(1);
    expect(res.retryAuthHeaders).toHaveLength(2);
    expect(res.retryAuthHeaders[1]).toBe("Bearer refreshed-admin-token");
    expect(res.retryAppliedUrl).toContain(`${SCRIPT_NAME}-p9-f2-retry`);

    // Finding 2b: applyCreation fails closed without retrying POST when refresh drops Workers Admin scope
    expect(res.narrowedRefreshCalls).toBe(1);
    expect(res.narrowedPostCalls).toBe(1);
    expect(res.narrowedErr).toMatch(/Workers Admin|workers-scripts\.admin/i);
  });

  it("prefers pinned version binding entry on name collision and allows canary rollback to already-applied DO migrations (Pass 10)", async () => {
    const editorUserId = await seedOAuthUser("pass10-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass10-regressions");
    const res = await hooks.runPass10RegressionsScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Finding 1: pinned version r2_bucket wins over stale /settings plain_text for DATA;
    // code-only upload stays auto-approvable and preserves both r2_bucket and non-colliding plain_text.
    expect(res.bindingCollisionRes.autoApprovable).toBe(true);
    expect(res.bindingCollisionRes.keepBindings).toEqual(["secret_text", "secret_key", "plain_text", "json", "r2_bucket"]);

    // Finding 2: canary rollback to already-active V1 with applied DO migration succeeds,
    // while unapplied DO migration target V3 is still rejected.
    expect(res.rollbackRes.postedDeployments).toEqual([
      {
        strategy: "percentage",
        versions: [{ version_id: "00000001-0001-4000-8000-000000000010", percentage: 100 }],
        annotations: { "workers/message": "revert canary" },
      },
    ]);
    expect(res.rollbackRes.unappliedErr).toMatch(/carries Durable Object migrations/);
  });

  it("fails closed on conflicting subdomain preview flags and uses pinned bindings for pending getVersion (Pass 11)", async () => {
    const editorUserId = await seedOAuthUser("pass11-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass11-regressions");
    const res = await hooks.runPass11RegressionsScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Finding 1a: staging with conflicting pinned vs legacy previews_enabled requires manual approval
    expect(res.conflictStageAutoApprovable).toBe(false);
    // Finding 1b: apply-time conflict refuses an already-staged auto-approved upload
    expect(res.applyConflictRes.stagedAutoApprovable).toBe(true);
    expect(res.applyConflictRes.applyErr).toMatch(/workers\.dev preview URLs are enabled or unknown/);
    // Complete modern { enabled: false, previews_enabled: false } still checks legacy /subdomain and fails closed on disagreement
    expect(res.completeConflictStageAutoApprovable).toBe(false);
    expect(res.completeApplyConflictRes.stagedAutoApprovable).toBe(true);
    expect(res.completeApplyConflictRes.applyErr).toMatch(/workers\.dev preview URLs are enabled or unknown/);
    // Finding 2: pending getVersion reflects only pinned version bindings, not stale /settings-only bindings
    expect(res.pendingBindings).toEqual([{ name: "DATA", type: "r2_bucket" }]);
  });

  it("fails closed on missing active deployment id and rejects oversized metadata+modules before queuing (Pass 12)", async () => {
    const editorUserId = await seedOAuthUser("pass12-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass12-regressions");
    const res = await hooks.runPass12RegressionsScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    expect(res.stageMissingIdErr).toMatch(/missing a valid active deployment ID/);
    expect(res.applyMissingIdRes.applyErr).toMatch(/missing a valid active deployment ID/);
    expect(res.applyMissingIdRes.postDeploymentsCalled).toBe(false);
    expect(res.oversizeRes.uploadErr).toMatch(/metadata \+ modules.*exceeds/);
    expect(res.oversizeRes.queuedCount).toBe(0);
  });

  it("ignores migration_tag in upload diff and projects 100-version deployable window with pending upload (Pass 13)", async () => {
    const editorUserId = await seedOAuthUser("pass13-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass13-regressions");
    const res = await hooks.runPass13RegressionsScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Finding 1: migration_tag on deployed DO Worker does not trigger dropped-config warning or manual approval
    expect(res.migrationTagRes.autoApprovable).toBe(true);
    expect(res.migrationTagRes.descriptionJson).not.toMatch(/migration_tag|Omitted live settings/);

    // Finding 3 / Pass 15 Finding 3: 100-version projected deployable window returns full window for deployable:true (ignoring pagination) and excludes the 100th live version
    expect(res.windowRes.allDeployableLen).toBe(100);
    expect(res.windowRes.allDeployableFirstId).toBe(res.windowRes.provId);
    expect(res.windowRes.allDeployableLastId).toBe(res.windowRes.secondOldestLiveId);
    expect(res.windowRes.allDeployableIncludesOldest).toBe(false);
    expect(res.windowRes.pagedDeployableLen).toBe(100);
    expect(res.windowRes.pagedDeployableLastId).toBe(res.windowRes.secondOldestLiveId);
    expect(res.windowRes.agedOutDeployErr).toMatch(/not in the deployable versions list/);
    expect(res.windowRes.retainedDeployVersions).toEqual([
      { versionId: res.windowRes.provId, percentage: 50 },
      { versionId: res.windowRes.secondOldestLiveId, percentage: 50 },
    ]);
  });

  it("keeps Worker fenced across facets on unknown write outcome until reconciled (Pass 14 Finding 1)", async () => {
    const editorUserId = await seedOAuthUser("pass14-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass14-regressions");
    const res = await hooks.runPass14RegressionsScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    expect(res.applyAErr).toMatch(/HTTP 504/i);
    expect(res.applyAFencedErr).toMatch(/fenced because a prior deployVersion had an unknown outcome/i);
    expect(res.applyAFencedErr).toMatch(/HTTP 504/i);
    expect(res.postsAfterA).toBe(1);
    // Sibling bindings receive only a generic reconciliation error without prior action name, upstream status, or version UUID (Pass 31 Finding 1)
    for (const siblingErr of [res.applyBFencedErr, res.applyB2StillFencedErr, res.applyAfterRejectAStillFencedErr]) {
      expect(siblingErr).toMatch(/fenced because a prior mutation had an unknown outcome/i);
      expect(siblingErr).not.toMatch(/deployVersion|504/i);
    }
    expect(res.sameWsUploadFenceReason).toMatch(/uploadVersion/);
    expect(res.sameWsUploadFenceReason).toMatch(/99999999-9999-4999-8999-999999999999/);
    for (const redacted of [res.otherWsUploadFenceReason, res.noWsUploadFenceReason]) {
      expect(redacted).toMatch(/fenced because a prior mutation had an unknown outcome/i);
      expect(redacted).not.toMatch(/uploadVersion|99999999-9999-4999-8999-999999999999/i);
    }
    expect(res.postsAfterBFenced).toBe(1);
    expect(res.postsAfterB2StillFenced).toBe(1);
    expect(res.postsAfterRejectAStillFenced).toBe(1);
    expect(res.indetReconcileErr).toMatch(/clearUnknownOutcomeFence/i);
    expect(res.landedIndetReconcileErr).toMatch(/clearUnknownOutcomeFence/i);
    expect(res.postsAfterB3Applied).toBe(2);
  });

  it("fences expired in-flight mutation leases and supports authorized reconciliation recovery (Pass 15/17 Findings 1 & 2)", async () => {
    const editorUserId = await seedOAuthUser("pass15-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass15-regressions");
    const res = await hooks.runPass15RegressionsScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    expect(res.listedHasPreviews).toEqual([true, false]);
    expect(res.noopReconcileStatus).toBe("no_lock");
    expect(res.queueLenAfterNoop).toBe(0);
    expect(res.siblingReconcileTag).toBe("worker.clear_unknown_outcome_fence");
    expect(res.siblingReconcileAutoApprovable).toBe(false);
    expect(res.siblingReconcileAwaitDecision).toBe(true);
    // Pass 27 Finding 1: fence-clear card and pre-submit guidance must use generic copy without cross-workspace details
    expect(res.siblingReconcileCardJson).toContain("unknown-outcome");
    expect(res.siblingReconcileCardJson).not.toMatch(/deployVersion|504|Gateway Timeout|Lock reason|22222222-2222-4222-8222-222222222222/i);
    expect(res.deploymentsCheckFailedErr).toMatch(/clearUnknownOutcomeFence/i);
    expect(res.deploymentsCheckFailedErr).not.toMatch(/deployVersion|504|Gateway Timeout|22222222-2222-4222-8222-222222222222/i);
    expect(res.siblingReconcileStatus).toBe("submitted");
    expect(res.postsAfterSiblingRecover).toBe(2);
    expect(res.acquiredLeaseOk).toBe(true);
    expect(res.expiredLeaseFenceErr).toMatch(/fenced because a prior mutation had an unknown outcome/i);
    expect(res.expiredLeaseFenceErr).not.toMatch(/deployVersion/i);
    expect(res.postsWhileExpiredFenced).toBe(2);
    expect(res.staleWhileLiveErr).toMatch(/no longer has the expected unknown-outcome lock/i);
    expect(res.liveLeaseSurvivedStaleReconcile).toBe(true);
    expect(res.staleReconcileErr).toMatch(/newer unknown-outcome lock/i);
    expect(res.expiredReconcileStatus).toBe("submitted");
    expect(res.postsAfterExpiredRecover).toBe(3);
  });

  it("keeps large staged uploads inspectable through their provisional handle with bounded inline content (Pass 21 Finding 2)", async () => {
    const adminUserId = await seedOAuthUser("pass21-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass21-large-staged");
    const res = await hooks.runPass21LargeStagedUploadScenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    const expectedModules = [
      {
        filename: "index.js",
        contentType: "application/javascript+module",
        sizeBytes: res.entrySource.length,
        content: res.entrySource,
        isBinary: false,
      },
      {
        filename: "helper.wasm",
        contentType: "application/wasm",
        sizeBytes: res.wasmBytes,
        isBinary: true,
      },
      {
        filename: "sub1.wasm",
        contentType: "application/wasm",
        sizeBytes: res.subWasmBytes,
        isBinary: true,
      },
      {
        filename: "sub2.wasm",
        contentType: "application/wasm",
        sizeBytes: res.subWasmBytes,
        isBinary: true,
      },
      {
        filename: "huge.js",
        contentType: "application/javascript+module",
        sizeBytes: res.hugeTextBytes,
        isBinary: false,
        contentOmitted: true,
      },
      {
        filename: "tail.js",
        contentType: "application/javascript+module",
        sizeBytes: res.tailSource.length,
        content: res.tailSource,
        isBinary: false,
      },
    ];
    for (const [content, expectedId] of [
      [res.byHandle, res.versionId],
      [res.byDefault, res.versionId],
      [res.afterApplyByHandle, res.resolvedVersionId],
      [res.afterApplyByDefault, res.resolvedVersionId],
    ] as const) {
      expect(content.versionId).toBe(expectedId);
      expect(content.mainModule).toBe("index.js");
      expect(content.totalBytes).toBe(res.expectedTotalBytes);
      expect(content.modules).toEqual(expectedModules);
    }
      expect(res.observerAllowed).toEqual(["observer"]);
  });

  it("preserves newer recovery locks against late errors and reconciles confirmed-404 deleteScript outcomes (Pass 22 Findings 1 & 2)", async () => {
    const adminUserId = await seedOAuthUser("pass22-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass22-regressions");
    const res = await hooks.runPass22RegressionsScenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    expect(res.reconciledA).toBe(true);
    expect(res.lateOverActiveLease).toBe(false);
    expect(res.fenceAfterLateOnLease).toBeNull();
    expect(res.leaseBStillAlive).toBe(true);
    expect(res.fencedB).toBe(true);
    expect(res.lateOverNewerFence).toBe(false);
    expect(res.preservedFenceActionLabel).toBe("deployVersion");
    expect(res.preservedFenceMatchesB).toBe(true);

      expect(res.deleteApplyErr).toMatch(/may have applied the change/i);
    expect(res.fenceAfterDeleteAction).toBe("deleteScript");
    expect(res.reconcile500Err).toMatch(/500|internal error|temporarily unavailable/i);
    expect(res.fenceStillPresentAfter500).toBe(true);
    expect(res.okReconcileStatus).toBe("submitted");
    expect(res.fenceAfter404Reconcile).toBeNull();
  });

  it("enforces a single provider-supported MIME list across staging and multipart upload (Pass 23 Finding 1)", async () => {
    const editorUserId = await seedOAuthUser("pass23-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass23-upload-mime");
    const res = await hooks.runPass23UploadMimeScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.explicitCssErr).toMatch(/capnweb-validate:.*uploadVersion\[0\]\.modules\[1\]|Unsupported Cloudflare Worker module content type/);
    expect(res.queuedAfterExplicitCss).toBe(0);
    expect(res.uploadedParts).toContainEqual({ name: "styles.css", contentType: "application/octet-stream" });
  });

  it("preserves per-entrypoint cache overrides on code-only uploads and fails closed on unsupported or unverified exports (Pass 24 Finding 1)", async () => {
    const editorUserId = await seedOAuthUser("pass24-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass24-upload-exports");
    const res = await hooks.runPass24UploadExportsScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.carryActionKind).toBe("worker.version.upload");
    expect(res.carryAutoApprovable).toBe(true);
    const carriedMeta = res.carriedMetaJson ? (JSON.parse(res.carriedMetaJson) as Record<string, unknown>) : undefined;
    expect(carriedMeta?.["cache_options"]).toEqual({ enabled: true });
    expect(carriedMeta?.["exports"]).toEqual({
      api: { type: "worker", cache: { enabled: false } },
    });
    expect(res.doErr).toMatch(/cannot be preserved safely/);
    expect(res.doQueued).toBe(0);
    expect(res.unpinnedErr).toMatch(/live per-entrypoint exports cannot be verified without the modern Worker version/);
    expect(res.unpinnedQueued).toBe(0);
    expect(res.unpinnedOffErr).toMatch(/live per-entrypoint exports cannot be verified without the modern Worker version/);
    expect(res.unpinnedOffQueued).toBe(0);
    const legacyOptInMeta = res.legacyOptInMetaJson
      ? (JSON.parse(res.legacyOptInMetaJson) as Record<string, unknown>)
      : undefined;
    expect(legacyOptInMeta?.["cache_options"]).toEqual({ enabled: false });
    expect(legacyOptInMeta?.["exports"]).toEqual({
      api: { type: "worker", cache: { enabled: true } },
    });
  });

  it("rejects multiple settings.placement.target entries before queueing approval (Pass 25 Finding 2)", async () => {
    const editorUserId = await seedOAuthUser("pass25-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass25-placement-target");
    const res = await hooks.runPass25PlacementTargetScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.multiErr).toMatch(/settings\.placement\.target must contain exactly one target/);
    expect(res.multiQueued).toBe(0);
    expect(res.singleQueued).toBe(1);
  });

  it("recognizes an interrupted reconciliation's own lock receipt on retry without clearing newer fences (Pass 26 Finding 3)", async () => {
    const editorUserId = await seedOAuthUser("pass26-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass26-reconcile-retry");
    const res = await hooks.runPass26ReconcileRetryScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.ownRetryErr).toBeNull();
    expect(res.otherActionErr).toMatch(/no longer has the expected unknown-outcome lock/i);
    expect(res.ownRetryWithNewerFenceErr).toBeNull();
    expect(res.newerFenceStillActive).toBe(true);
  });

  it("redacts live version UUIDs on staging drift and paginates staged + live listVersions within perPage without skipping live items (Pass 28 Findings 1 & 3)", async () => {
    const editorUserId = await seedOAuthUser("pass28-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass28-regressions");
    const res = await hooks.runPass28RegressionsScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.stagingDriftErr).toMatch(/latest version changed while staging uploadVersion/i);
    expect(res.stagingDriftErr).not.toContain(res.v1);
    expect(res.stagingDriftErr).not.toContain(res.v2);
    expect(res.pagination.p1s1).toEqual([res.pagination.provId]);
    expect(res.pagination.p2s1).toEqual([res.v1]);
    expect(res.pagination.p3s1).toEqual([res.v2]);
    expect(res.pagination.p4s1).toEqual([res.v3]);
    expect(res.pagination.p5s1).toEqual([]);
    expect(res.pagination.p1s2).toEqual([res.pagination.provId, res.v1]);
    expect(res.pagination.p2s2).toEqual([res.v2, res.v3]);
    expect(res.pagination.p3s2).toEqual([]);
    expect(res.pagination.nonDeployable).toEqual([res.pagination.provId, res.v1]);
    expect(res.pagination.nonDeployableP2).toEqual([res.v2, res.v3]);
  });

  it("keeps bound in-flight upload handle deployable without shrinking the 100-version window and avoids nested pinned-identity checks on legacy reads (Pass 30 Findings 1 & 3)", async () => {
    const editorUserId = await seedOAuthUser("pass30-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass30-regressions");
    const res = await hooks.runPass30RegressionsScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.deployResult.deployedVersions).toEqual([
      { versionId: res.deployResult.provId, percentage: 50 },
      { versionId: res.deployResult.v100, percentage: 50 },
    ]);
    // Resolved upload uses live pagination consistently without duplicating the version or shrinking the 100-version window
    expect(res.deployResult.listedDeployableIds).toHaveLength(100);
    expect(res.deployResult.listedDeployableIds[0]).toBe(res.deployResult.vNew);
    expect(res.deployResult.listedDeployableIds).not.toContain(res.deployResult.provId);
    expect(res.deployResult.listedDeployableIds).toContain(res.deployResult.v100);
    expect(new Set(res.deployResult.listedDeployableIds).size).toBe(100);
    expect(res.deployResult.listedPage1Ids).toHaveLength(100);
    expect(res.deployResult.listedPage1Ids[0]).toBe(res.deployResult.vNew);
    expect(res.deployResult.listedPage1Ids).not.toContain(res.deployResult.provId);
    expect(res.deployResult.listedPage1Ids).toContain(res.deployResult.v100);
    expect(res.deployResult.listedPage1SmallIds).toEqual([res.deployResult.vNew, res.deployResult.v2]);
    expect(res.deployResult.listedPage2SmallIds).toEqual([res.deployResult.v3, res.deployResult.v4]);
    // A resolved receipt reads the live version even while its journal entry is still claimed
    expect(res.deployResult.resolvedDetail).toEqual({ id: res.deployResult.vNew, number: 101 });
    expect(res.deployResult.resolvedDetailSubresources.some((r: string) => r.endsWith(`/${res.deployResult.vNew}`))).toBe(true);
    // 1 before + 1 after identity check per legacy request (2 modern + 1 legacy = 3, NOT 5)
    expect(res.requestCounts.getSettingsCounts).toEqual({
      identityChecks: 2,
      legacySettingsReads: 1,
    });
    expect(res.requestCounts.singlePageCounts).toEqual({
      identityChecks: 2,
      legacyVersionReads: 1,
    });
    // Two-page read while upload is pending: livePage(1) + direct livePage(2) = 2 legacy reads * 2 identity checks = 4 (NOT 8)
    expect(res.requestCounts.twoPageCounts).toEqual({
      identityChecks: 4,
      legacyVersionReads: 2,
      count: 2,
    });
  });

  it("enforces per-binding access ceiling so read-only/legacy/editor bindings cannot escalate after OAuth step-up (Pass 32 Finding 1)", async () => {
    const label = "pass32-stepup";
    const workerId = "worker-uuid-pass32";
    const scriptName = `${SCRIPT_NAME}-p32`;
    const hooks = env.TEST_HOOKS.getByName("pass32-stepup");

    // 1. Mint a real CloudflareWorkerScriptGatekeeper facet while UserAccount only holds read-only scopes
    const userId = await seedOAuthUser(label, [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
    ]);
    const mintedRo = await hooks.mintPass32WorkerBinding("p32-ro-minted", userId, {
      accountId: ACCOUNT_ID,
      scriptName,
      workerId,
    });
    expect(mintedRo.url).toBe(`https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/${scriptName}`);
    expect(mintedRo.tsType).toBe("CloudflareWorkerScriptSession");
    expect(mintedRo.snippet).toContain("(read-only)");
    // Pass 68 Finding 1: requesting edit/admin while UserAccount only holds read-only scopes must fail closed (no silent downgrade)
    const roRejectEdit = await hooks.tryMintPass32WorkerBinding("p32-ro-reject-edit", userId, {
      accountId: ACCOUNT_ID,
      scriptName,
      workerId,
      access: "edit",
    });
    expect(roRejectEdit.ok).toBe(false);
    if (!roRejectEdit.ok) expect(roRejectEdit.error).toMatch(/Workers Editor permission/);
    const roRejectAdmin = await hooks.tryMintPass32WorkerBinding("p32-ro-reject-admin", userId, {
      accountId: ACCOUNT_ID,
      scriptName,
      workerId,
      access: "admin",
    });
    expect(roRejectAdmin.ok).toBe(false);
    if (!roRejectAdmin.ok) expect(roRejectAdmin.error).toMatch(/Workers Admin permission/);

    // 2. Step up the SAME UserAccount to full Workers Admin scopes
    await seedOAuthUser(label, [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);

    // Real minted read-only binding AND legacy omitted-access binding MUST stay read-only with 0 upstream mutations
    for (const [facetName, legacyOmittedAccess] of [
      ["p32-ro-minted", false],
      ["p32-legacy-omitted", true],
    ] as const) {
      const res = await hooks.exercisePass32WorkerBinding(facetName, {
        userObjectId: userId,
        accountId: ACCOUNT_ID,
        scriptName,
        workerId,
        legacyOmittedAccess,
      });
      expect(res.tsType).toBe("CloudflareWorkerScriptSession");
      expect(res.snippet).toContain("(read-only)");
      expect(res.readOk).toBe(true);
      expect(res.autoApprovable).toEqual([]);
      expect(res.uploadErr).toMatch(/Workers Editor permission/);
      expect(res.deployErr).toMatch(/Workers Editor permission/);
      expect(res.subdomainErr).toMatch(/Workers Editor permission/);
      expect(res.rollbackErr).toMatch(/Workers Editor permission/);
      expect(res.deleteErr).toMatch(/Workers Admin permission/);
      expect(res.mutations).toEqual([]);
    }

    // 2b. Pass 33 Finding 1: even when the connected account ALREADY holds Admin scopes, a bare URL (default read)
    // stays read-only and does NOT inherit Editor/Admin from another Worker's grant.
    const mintedDefaultRo = await hooks.mintPass32WorkerBinding("p33-admin-account-default-ro", userId, {
      accountId: ACCOUNT_ID,
      scriptName,
      workerId,
    });
    expect(mintedDefaultRo.tsType).toBe("CloudflareWorkerScriptSession");
    const defaultRoRes = await hooks.exercisePass32WorkerBinding("p33-admin-account-default-ro", {
      userObjectId: userId,
      accountId: ACCOUNT_ID,
      scriptName,
      workerId,
    });
    expect(defaultRoRes.tsType).toBe("CloudflareWorkerScriptSession");
    expect(defaultRoRes.readOk).toBe(true);
    expect(defaultRoRes.autoApprovable).toEqual([]);
    expect(defaultRoRes.uploadErr).toMatch(/Workers Editor permission/);
    expect(defaultRoRes.deleteErr).toMatch(/Workers Admin permission/);
    expect(defaultRoRes.mutations).toEqual([]);

    // 3. While UserAccount only holds Editor scopes, requesting `?access=admin` fails closed (Pass 68 Finding 1)
    // instead of silently downgrading; requesting `?access=edit` mints Editor and stays capped after stepping up to Admin.
    await seedOAuthUser(label, [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const editRejectAdmin = await hooks.tryMintPass32WorkerBinding("p32-edit-reject-admin", userId, {
      accountId: ACCOUNT_ID,
      scriptName,
      workerId,
      access: "admin",
    });
    expect(editRejectAdmin.ok).toBe(false);
    if (!editRejectAdmin.ok) expect(editRejectAdmin.error).toMatch(/Workers Admin permission/);
    const mintedEdit = await hooks.mintPass32WorkerBinding("p32-edit-minted", userId, {
      accountId: ACCOUNT_ID,
      scriptName,
      workerId,
      access: "edit",
    });
    expect(mintedEdit.url).toBe(`https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/${scriptName}?access=edit`);
    expect(mintedEdit.tsType).toBe("CloudflareWorkerScriptEditorSession");
    expect(mintedEdit.snippet).not.toMatch(/delete/i);
    await seedOAuthUser(label, [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const editRes = await hooks.exercisePass32WorkerBinding("p32-edit-minted", {
      userObjectId: userId,
      accountId: ACCOUNT_ID,
      scriptName,
      workerId,
    });
    expect(editRes.tsType).toBe("CloudflareWorkerScriptEditorSession");
    expect(editRes.uploadErr).toBeNull();
    expect(editRes.deleteErr).toMatch(/Workers Admin permission/);
    expect(editRes.mutations).toContain("upload");
    expect(editRes.mutations).not.toContain("delete");

    // 4. Mint real binding requesting `?access=admin` while UserAccount holds Admin scopes: live OAuth downgrade still blocks Delete
    const mintedAdmin = await hooks.mintPass32WorkerBinding("p32-admin-minted", userId, {
      accountId: ACCOUNT_ID,
      scriptName,
      workerId,
      access: "admin",
    });
    expect(mintedAdmin.url).toBe(`https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/${scriptName}?access=admin`);
    expect(mintedAdmin.tsType).toBe("CloudflareWorkerScriptAdminSession");
    expect(mintedAdmin.snippet).toMatch(/delete/i);
    await seedOAuthUser(label, [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const downgradedRes = await hooks.exercisePass32WorkerBinding("p32-admin-minted", {
      userObjectId: userId,
      accountId: ACCOUNT_ID,
      scriptName,
      workerId,
    });
    expect(downgradedRes.tsType).toBe("CloudflareWorkerScriptAdminSession");
    expect(downgradedRes.deleteErr).toMatch(/Workers Admin permission/);
    expect(downgradedRes.mutations).not.toContain("delete");
  });

  it("keeps unknown-outcome fences active while live state is indeterminate and requires proven state or explicit clearUnknownOutcomeFence (Pass 34 Finding 1)", async () => {
    const adminUserId = await seedOAuthUser("pass34-fence-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass34-fence");
    const res = await hooks.runPass34IndeterminateFenceScenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.deployIndetReconcileErr).toMatch(/cannot be proven automatically.*clearUnknownOutcomeFence/i);
    expect(res.deployReconcileQueued).toBe(0);
    expect(res.sameSessionReconcileErr).toMatch(/clearUnknownOutcomeFence/i);
    expect(res.deployStillFencedErr).toMatch(/fenced/i);
    expect(res.deployPostsWhileFenced).toBe(1);
    expect(res.clearCardTag).toBe("worker.clear_unknown_outcome_fence");
    expect(res.clearCardAutoApprovable).toBe(false);
    expect(res.clearCardAwaitDecision).toBe(true);
    expect(res.clearFenceErr).toBeNull();
    expect(res.deployAfterClearErr).toBeNull();
    expect(res.deployPostsAfterClear).toBe(2);
    expect(res.rollbackReconcileErr).toMatch(/cannot be proven automatically.*clearUnknownOutcomeFence/i);
    expect(res.rollbackReconcileQueued).toBe(0);
    expect(res.rollbackClearErr).toBeNull();
    expect(res.subIndetReconcileErr).toMatch(/cannot be proven automatically.*clearUnknownOutcomeFence/i);
    expect(res.subProvenReconcileErr).toMatch(/cannot be proven automatically.*clearUnknownOutcomeFence/i);
    expect(res.subReconcileQueued).toBe(0);
    expect(res.subClearErr).toBeNull();
    expect(res.subUnreadableReconcileErr).toMatch(/cannot be proven automatically.*clearUnknownOutcomeFence/i);
    expect(res.subUnreadableClearErr).toBeNull();
    expect(res.uploadIndetReconcileErr).toMatch(/cannot be proven automatically.*clearUnknownOutcomeFence/i);
    expect(res.uploadUnrelatedVersionReconcileErr).toMatch(/cannot be proven automatically.*clearUnknownOutcomeFence/i);
    expect(res.uploadReconcileQueued).toBe(0);
    expect(res.uploadClearErr).toBeNull();
    expect(res.deleteIndetReconcileErr).toMatch(/live state has not confirmed/i);
    expect(res.deleteProvenReconcileErr).toBeNull();
  });

  it("enforces post-creation Worker access selection, receipt replay access checks, and creatablePattern on createResource (Pass 36 Findings 1 & 3)", async () => {
    const adminUserId = await seedOAuthUser("pass36-create-access", [
      "offline_access",
      "workers-observability.read",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass36-create-access");
    const res = await hooks.runPass36WorkerCreationAccessScenario(adminUserId, {
      accountId: ACCOUNT_ID,
    });
    expect(res.underscoreNameErr).toMatch(/Invalid Cloudflare Worker name/i);

    expect(res.defaultEdit.pendingTsType).toBe("CloudflareWorkerScriptEditorSession");
    expect(res.defaultEdit.boundTsType).toBe("CloudflareWorkerScriptEditorSession");
    expect(res.defaultEdit.resourceUrl).toBe(
      `https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/p36-default-edit?access=edit`,
    );
    expect(res.defaultEdit.readOverrideErr).toMatch(/always binds with "edit" access/i);
    expect(res.defaultEdit.adminOverrideErr).toMatch(/always binds with "edit" access/i);
    expect(res.defaultEdit.mismatchReplayErr).toMatch(/already created in Cloudflare account/i);
    expect(res.defaultEdit.settingsOk).toBe(true);
    expect(res.defaultEdit.uploadErr).toBeNull();
    expect(res.defaultEdit.deleteErr).toMatch(/Workers Admin permission/i);
    expect(res.defaultEdit.deleted).toBe(false);
  });

  it("requires a live OAuth grant before clearUnknownOutcomeFence clears a fence (Pass 36 Finding 2)", async () => {
    const adminUserId = await seedOAuthUser("pass36-clear-grant", [
      "offline_access",
      "workers-observability.read",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass36-clear-grant");
    const seeded = await hooks.runPass36SeedDeleteFence(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(seeded.deleteErr).toMatch(/may have applied|ambiguous|unknown|timeout/i);

    const expireWithAdminScopes = async () => {
      await runInDurableObject(
        env.USER_ACCOUNT.get(env.USER_ACCOUNT.idFromString(adminUserId)),
        (account, state) => {
          state.storage.kv.put("refreshToken", "refresh-pass36");
          state.storage.kv.put("accessToken", {
            token: "expired-pass36",
            expires: Date.now() - 10_000,
          });
          state.storage.kv.put("grantedScopes", [
            "offline_access",
            "workers-observability.read",
            "workers-scripts.metadata_read",
            "workers-scripts.edit",
            "workers-scripts.admin",
          ]);
          void account;
        },
      );
    };

    await expireWithAdminScopes();
    const narrowed = await hooks.runPass36AttemptClearFence(
      adminUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      "narrowed",
    );
    expect(narrowed.refreshCalls).toBe(1);
    expect(narrowed.workerApiCalls).toBe(0);
    expect(narrowed.queuedCount).toBe(0);
    expect(narrowed.clearErr).toMatch(/Workers Admin permission/i);
    expect(narrowed.fencePresent).toBe(true);

    await expireWithAdminScopes();
    const refreshErr = await hooks.runPass36AttemptClearFence(
      adminUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      "refresh_error",
    );
    expect(refreshErr.refreshCalls).toBe(1);
    expect(refreshErr.workerApiCalls).toBe(0);
    expect(refreshErr.queuedCount).toBe(0);
    expect(refreshErr.clearErr).toMatch(/refresh|credentials|unavailable/i);
    expect(refreshErr.fencePresent).toBe(true);

    // Pass 40 Finding 1: live pinned-Worker access must be verified before clearing the fence
    await expireWithAdminScopes();
    const iamRevoked = await hooks.runPass36AttemptClearFence(
      adminUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      "iam_revoked",
    );
    expect(iamRevoked.refreshCalls).toBe(1);
    expect(iamRevoked.workerApiCalls).toBe(1);
    expect(iamRevoked.clearErr).toMatch(/403|forbidden|denied|permission/i);
    expect(iamRevoked.fencePresent).toBe(true);

    await expireWithAdminScopes();
    const mismatch = await hooks.runPass36AttemptClearFence(
      adminUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      "worker_mismatch",
    );
    expect(mismatch.refreshCalls).toBe(1);
    expect(mismatch.workerApiCalls).toBe(1);
    expect(mismatch.clearErr).toMatch(/pinned identity/i);
    expect(mismatch.fencePresent).toBe(true);

    // 401 on live Worker access check refreshes token and retries before clearing
    await runInDurableObject(
      env.USER_ACCOUNT.get(env.USER_ACCOUNT.idFromString(adminUserId)),
      (account, state) => {
        state.storage.kv.put("refreshToken", "refresh-pass40");
        state.storage.kv.put("accessToken", {
          token: "stale-valid-pass40",
          expires: Date.now() + 600_000,
        });
        void account;
      },
    );
    const retry401 = await hooks.runPass36AttemptClearFence(
      adminUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      "retry_401_ok",
    );
    expect(retry401.refreshCalls).toBe(1);
    expect(retry401.workerApiCalls).toBe(2);
    expect(retry401.clearErr).toBeNull();
    expect(retry401.fencePresent).toBe(false);

    // Re-seed fence and confirm standard expired-token refresh + live pinned-Worker check clears it
    await hooks.runPass36SeedDeleteFence(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    await expireWithAdminScopes();
    const ok = await hooks.runPass36AttemptClearFence(
      adminUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      "admin",
    );
    expect(ok.refreshCalls).toBe(1);
    expect(ok.workerApiCalls).toBe(1);
    expect(ok.clearErr).toBeNull();
    expect(ok.fencePresent).toBe(false);
  });

  it("preserves unbound modern static assets on code-only uploads and authorizes observation before reading unknown-outcome fences (Pass 38 Findings 1 & 2)", async () => {
    const editorUserId = await seedOAuthUser("pass38-regressions", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass38-regressions");
    const res = await hooks.runPass38RegressionsScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    // Finding 1: unbound static assets (`assets.config` without an `assets` binding) must still send `keep_assets: true` (and require manual approval since Pass 88)
    expect(res.assetsUpload.autoApprovable).toBe(false);
    expect(res.assetsUpload.uploadKeepAssets).toBe(true);
    // Finding 2: unapproved observers cannot probe fence existence (`no_lock` vs `submitted`)
    expect(res.reconcileNoFenceDeniedErr).toMatch(/Observer access denied/i);
    expect(res.clearNoFenceDeniedErr).toMatch(/Observer access denied/i);
    expect(res.reconcileWithFenceDeniedErr).toMatch(/Observer access denied/i);
    expect(res.clearWithFenceDeniedErr).toMatch(/Observer access denied/i);
    expect(res.noFenceDeniedActions).toBe(0);
    expect(res.withFenceDeniedActions).toBe(0);
    // Authorized observer records the canonical Worker subresource and submits reconciliation
    expect(res.authorizedReconcileStatus).toBe("submitted");
    expect(res.authorizedSubresources).toContain(res.expectedSubresource);
  });

  it("keeps admin-only uploadVersion fence recovery behind Workers Admin and deduplicates mid-fetch upload resolution in listVersions (Pass 39 Findings 1 & 3)", async () => {
    const adminUserId = await seedOAuthUser("pass39-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const editorUserId = await seedOAuthUser("pass39-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass39-regressions");
    const res = await hooks.runPass39RegressionsScenario(adminUserId, editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    // Finding 1: admin-only uploadVersion fence requires Workers Admin for recovery
    expect(res.uploadTimedOutErr).toMatch(/504|unknown|timeout/i);
    expect(res.fenceActionLabel).toBe("uploadVersion");
    expect(res.fenceRequiresAdmin).toBe(true);
    expect(res.editorReconcileErr).toMatch(/Workers Admin/i);
    expect(res.editorClearErr).toMatch(/Workers Admin/i);
    expect(res.editorQueuedActions).toBe(0);
    expect(res.fenceClearedAfterAdmin).toBe(true);
    expect(res.acquiredExpiryOk).toBe(true);
    expect(res.expiryFenceRequiresAdmin).toBe(true);
    // Once upload resolves mid-fetch, listVersions() uses live pagination without emitting both handle and UUID
    expect(res.raceListedIds).toEqual([res.v2Uuid, res.v1Uuid]);
    expect(res.raceListedIds).not.toContain(res.raceProvisionalId);
  });

  it("enforces Workers Admin checks for Secrets Store bindings at staging and apply (Pass 41 Finding 1)", async () => {
    const adminUserId = await seedOAuthUser("pass41-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const editorUserId = await seedOAuthUser("pass41-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass41-secrets-store");
    const res = await hooks.runPass41SecretsStoreScenario(adminUserId, editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.editorDetachErr).toMatch(/Workers Admin/i);
    expect(res.detachQueuedActions).toBe(0);
    expect(res.editorReplaceErr).toMatch(/Workers Admin/i);
    expect(res.replaceQueuedActions).toBe(0);
    expect(res.driftApplyErr).toMatch(/secrets changed after approval/i);
    expect(res.adminApplyErr).toBeNull();
  });

  it("refuses code-only upload when pinned version omits bindings even if /settings has a stale list (Pass 42 Finding 1)", async () => {
    const adminUserId = await seedOAuthUser("pass42-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const editorUserId = await seedOAuthUser("pass42-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass42-binding-inventory");
    const res = await hooks.runPass42BindingInventoryScenario(adminUserId, editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.codeOnlyErr).toMatch(/binding inventory could not be verified/i);
    expect(res.codeOnlyQueued).toBe(0);
    expect(res.explicitAuto).toBe(false);
    expect(res.verifiedAutoApprovable).toBe(true);
    expect(res.verifiedKeepBindings).toEqual(["secret_text", "secret_key", "plain_text", "json", "r2_bucket"]);
  });

  it("rejects attaching cross-resource bindings and requires Workers Admin at staging and dispatch when removing inherited secrets_store_secret bindings", async () => {
    const adminUserId = await seedOAuthUser("pass43-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const narrowedAdminUserId = await seedOAuthUser("pass43-admin-narrowed", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass43-secrets-store-attach");
    const res = await hooks.runPass43SecretsStoreAttachScenario(adminUserId, narrowedAdminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    // Cross-resource bindings (secrets_store_secret, kv_namespace) rejected at RPC boundary for both Editor and Admin
    expect(res.editorZeroErr).toMatch(/Expected union|cross-resource binding/i);
    expect(res.editorZeroQueued).toBe(0);
    expect(res.adminCrossErr).toMatch(/Expected union|cross-resource binding/i);
    expect(res.adminCrossQueued).toBe(0);
    // Preserving unchanged inherited cross-resource bindings + adding a local plain_text binding works on Editor
    expect(res.preserveAuto).toBe(false);
    expect(JSON.parse(res.preserveBindingsJson)).toEqual([{ name: "LOCAL_VAR", type: "plain_text", text: "safe" }]);
    expect(JSON.parse(res.preserveKeepBindingsJson)).toEqual([
      "secret_text",
      "secret_key",
      "plain_text",
      "json",
      "kv_namespace",
      "secrets_store_secret",
    ]);
    // Removing an existing inherited secrets_store_secret requires Workers Admin at staging and dispatch
    expect(res.editorExistingErr).toMatch(/Workers Admin|workers-scripts\.admin/i);
    expect(res.editorExistingQueued).toBe(0);
    expect(res.narrowedStageAutoApprovable).toBe(false);
    expect(res.narrowedPostAttempts).toBe(1);
    expect(res.narrowedRefreshCalls).toBe(1);
    expect(res.narrowedApplyErr).toMatch(/Workers Admin|workers-scripts\.admin/i);
    expect(res.adminOkAutoApprovable).toBe(false);
    expect(JSON.parse(res.adminOkPostedBindingsJson)).toEqual([
      { name: "PLAIN", type: "inherit" },
      { name: "LIVE_KV", type: "inherit" },
    ]);
    expect(JSON.parse(res.adminOkPostedKeepBindingsJson)).toBeNull();
    // Explicit "assets" binding is rejected before queuing on brand-new and asset-less Workers,
    // and accepted with keep_assets: true when the Worker has an inherited static asset bundle.
    expect(res.zeroAssetsErr).toMatch(/no static asset bundle to inherit/i);
    expect(res.zeroAssetsQueued).toBe(0);
    expect(res.existingAssetsErr).toMatch(/no static asset bundle to inherit/i);
    expect(res.existingAssetsQueued).toBe(0);
    expect(res.inheritedAssetsQueued).toBe(1);
    expect(res.inheritedAssetsKeepAssets).toBe(true);
    expect(JSON.parse(res.inheritedAssetsBindingsJson)).toEqual([{ name: "ASSETS", type: "assets" }]);
  });

  it("does not persist unknown-outcome fences on preflight lease expiry or preflight failure (Pass 44 Finding 1)", async () => {
    const adminUserId = await seedOAuthUser("pass44-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass44-preflight-lease");
    const res = await hooks.runPass44PreflightLeaseExpiryScenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.preflightLeaseOk).toBe(true);
    expect(res.fenceAfterPreflightExpiry).toBeNull();
    expect(res.postPreflightLeaseOk).toBe(true);
    expect(res.marked).toBe(true);
    expect(res.fenceAfterPostDispatchAction).toBe("setSubdomain");
    expect(res.blockedAfterPostDispatchOk).toBe(false);
    expect(res.preflightApplyErr).toMatch(/500|transient preflight/i);
    expect(res.postsAfterPreflightFail).toBe(0);
    expect(res.fenceAfterPreflightFail).toBeNull();
    expect(res.postsAfterRecovery).toBe(1);
    expect(res.postDispatch504Err).toMatch(/may have applied|504|timeout/i);
    expect(res.fenceAfter504Action).toBe("setSubdomain");
    expect(res.preDispatchExpiryIsTerminal).toBe(false);
    expect(res.preDispatchExpiryMsg).toMatch(/expired before request dispatch/i);
  });

  it("requires confirmed not-found 404 before zero-version modern upload fallback (Pass 46 Finding 1)", async () => {
    const adminUserId = await seedOAuthUser("pass46-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass46-fallback404");
    const res = await hooks.runPass46ZeroVersionFallback404Scenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.refusal404.legacyPostCount).toBe(1);
    expect(res.refusal404.modernPostCount).toBe(0);
    expect(res.refusal404.applyErr).toMatch(/permission|10023|forbidden/i);
    expect(res.refusal404.fence).toBeNull();

    expect(res.rateLimit404.legacyPostCount).toBe(1);
    expect(res.rateLimit404.modernPostCount).toBe(0);
    expect(res.rateLimit404.applyErr).toMatch(/rate limit|971|retry|404/i);
    expect(res.rateLimit404.fence).toBeNull();

    expect(res.confirmedNotFound404.legacyPostCount).toBe(1);
    expect(res.confirmedNotFound404.modernPostCount).toBe(1);
    expect(res.confirmedNotFound404.applyErr).toBeNull();
    expect(res.confirmedNotFound404.fence).toBeNull();
  });

  it("recovers a deleted Worker's deleteScript unknown-outcome fence with observers attached without bypassing Admin/404 checks (Pass 50 Finding 1)", async () => {
    const adminUserId = await seedOAuthUser("pass50-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const preDeleteObserverUserId = await seedOAuthUser("pass50-observer-pre", [
      "offline_access",
      "workers-scripts.metadata_read",
    ]);
    const observerUserId = await seedOAuthUser("pass50-observer", [
      "offline_access",
      "workers-scripts.metadata_read",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass50-delete-recovery-observer");
    const res = await hooks.runPass50DeletedDeleteRecoveryWithObserverScenario(
      adminUserId,
      preDeleteObserverUserId,
      observerUserId,
      {
        accountId: ACCOUNT_ID,
        scriptName: SCRIPT_NAME,
      },
    );
      // Non-ambiguous 403 deleteScript cleans up local recovery and still runs observation check.
      expect(res.cleanDeleteErr).toMatch(/Workers Admin permission|workers-scripts\.admin/i);
    expect(res.cleanReconcileStatus).toBe("no_lock");
    expect(res.cleanReconcileObservations).toBe(1);

    // Ambiguous deleteScript leaves Worker 404 (so live observer probe denies access) and fences the Worker.
    expect(res.deleteUnknownErr).toMatch(/may have applied the change|unknown|outcome/i);
    expect(res.fenceAfterDeleteAction).toBe("deleteScript");
    expect(res.probeAfterDeleteAllowed).toEqual([]);

    // Non-originating sibling binding still runs observer probe and is denied on the 404 Worker.
    expect(res.siblingReconcileErr).toMatch(/observer access denied/);

    // Originating binding submits reconcileUnknownOutcome without triggering the dead-Worker observer probe.
    expect(res.originReconcileStatus).toBe("submitted");
    expect(res.originReconcileObservations).toBe(0);
    expect(res.originReconcileActionId).not.toBeNull();

    // Downgraded non-Admin scopes cannot apply the recovery card and cannot clear the fence.
    const adminAccountId = env.USER_ACCOUNT.idFromString(adminUserId);
    await runInDurableObject(env.USER_ACCOUNT.get(adminAccountId), (_account, state) => {
      state.storage.kv.put("grantedScopes", ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit"]);
    });
    const downgraded = await hooks.runPass50ApplyDeletedDeleteReconcileStep(
      adminUserId,
      observerUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      res.originReconcileActionId!,
      false,
    );
    expect(downgraded.applyErr).toMatch(/Workers Admin/i);
    expect(downgraded.fenceId).not.toBeNull();

    // Admin apply verifies confirmed-404 and clears both shared fence and local recovery record.
    await runInDurableObject(env.USER_ACCOUNT.get(adminAccountId), (_account, state) => {
      state.storage.kv.put("grantedScopes", [
        "offline_access",
        "workers-scripts.metadata_read",
        "workers-scripts.edit",
        "workers-scripts.admin",
      ]);
    });
    const applied = await hooks.runPass50ApplyDeletedDeleteReconcileStep(
      adminUserId,
      observerUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      res.originReconcileActionId!,
      true,
    );
    expect(applied.resubmitObservations).toBe(0);
    expect(applied.applyErr).toBeNull();
    expect(applied.fenceId).toBeNull();

    // Once cleared, subsequent reconcile calls run the observer probe again.
    expect(applied.postClearReconcileErr).toMatch(/observer access denied/);
  });

  it("refreshes expired OAuth tokens before checking write scopes so stale cached scopes cannot block valid refreshes or bypass narrowed refreshes (Pass 51 Finding 2)", async () => {
    const hooks = env.TEST_HOOKS.getByName("pass51-auth-refresh");

    // 1. Stale narrowed cached scopes + expired token -> refresh restores Admin scopes and write succeeds.
    const upgradedUserId = await seedOAuthUser("pass51-upgrade", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const stagedUp = await hooks.runPass51StageDeleteForRefreshStep(
      upgradedUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      "511",
    );
    const upAcctId = env.USER_ACCOUNT.idFromString(upgradedUserId);
    await runInDurableObject(env.USER_ACCOUNT.get(upAcctId), (_account, state) => {
      state.storage.kv.put("grantedScopes", ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit"]);
      state.storage.kv.put("accessToken", { token: "expired-p51-up", expires: Date.now() - 60_000 });
      state.storage.kv.put("refreshToken", "refresh-seed-up");
    });
    const upRes = await hooks.runPass51ApplyDeleteWithOAuthRefreshStep(
      upgradedUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      "511",
      stagedUp.actionId,
      "offline_access workers-scripts.metadata_read workers-scripts.edit workers-scripts.admin",
    );
    expect(upRes.refreshCalls).toBe(1);
    expect(upRes.deleteCalls).toBe(1);
    expect(upRes.applyErr).toBeNull();

    // 2. Stale Admin cached scopes + expired token -> refresh narrows to Editor-only -> rejected before DELETE dispatch.
    const downgradedUserId = await seedOAuthUser("pass51-downgrade", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const stagedDown = await hooks.runPass51StageDeleteForRefreshStep(
      downgradedUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      "512",
    );
    const downAcctId = env.USER_ACCOUNT.idFromString(downgradedUserId);
    await runInDurableObject(env.USER_ACCOUNT.get(downAcctId), (_account, state) => {
      state.storage.kv.put("accessToken", { token: "expired-p51-down", expires: Date.now() - 60_000 });
      state.storage.kv.put("refreshToken", "refresh-seed-down");
    });
    const downRes = await hooks.runPass51ApplyDeleteWithOAuthRefreshStep(
      downgradedUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      "512",
      stagedDown.actionId,
      "offline_access workers-scripts.metadata_read workers-scripts.edit",
    );
    expect(downRes.refreshCalls).toBe(1);
    expect(downRes.deleteCalls).toBe(0);
    expect(downRes.applyErr).toMatch(/Workers Admin/i);
  });

  it("checks live OAuth grant before queuing writes and records create_config on first upload (Pass 52 Findings 1 & 3)", async () => {
    const editorUserId = await seedOAuthUser("pass52-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const acctId = env.USER_ACCOUNT.idFromString(editorUserId);
    const expireWithEditorScopes = async () => {
      await runInDurableObject(env.USER_ACCOUNT.get(acctId), (_account, state) => {
        state.storage.kv.put("grantedScopes", [
          "offline_access",
          "workers-scripts.metadata_read",
          "workers-scripts.edit",
        ]);
        state.storage.kv.put("accessToken", { token: "expired-p52", expires: Date.now() - 60_000 });
        state.storage.kv.put("refreshToken", "refresh-seed-p52");
      });
    };

    const hooks = env.TEST_HOOKS.getByName("pass52-regressions");

    // Finding 1: expired token refreshes narrowing Editor -> Read -> uploadVersion refuses at staging
    // with 0 Worker API calls and 0 queued cards (binding stays unblocked).
    await expireWithEditorScopes();
    const narrowed = await hooks.runPass52NarrowedStagingAndFirstUploadTagStep(
      editorUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      "narrowed",
    );
    expect(narrowed.refreshCalls).toBe(1);
    expect(narrowed.workerApiCalls).toBe(0);
    expect(narrowed.queuedCount).toBe(0);
    expect(narrowed.stageErr).toMatch(/Workers Editor/i);

    // Once Editor grant is restored, the same binding stages cleanly (no stuck pending card)
    // and Finding 3: first upload on a 0-version Worker records `worker.resource.version.create_config`.
    await expireWithEditorScopes();
    const restored = await hooks.runPass52NarrowedStagingAndFirstUploadTagStep(
      editorUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      "restored",
    );
    expect(restored.stageErr).toBeNull();
    expect(restored.refreshCalls).toBe(1);
    expect(restored.queuedCount).toBe(1);
    expect(restored.actionTag).toBe("worker.resource.version.create_config");
    expect(restored.awaitDecision).toBe(false);
    expect(restored.autoApprovable).toBe(false);

    // Finding 3 (await-decision path): 0-version Worker with previews_enabled records `worker.resource.version.create_config` with await-decision.
    const awaitRes = await hooks.runPass52NarrowedStagingAndFirstUploadTagStep(
      editorUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      "zero_version_await",
    );
    expect(awaitRes.stageErr).toBeNull();
    expect(awaitRes.queuedCount).toBe(1);
    expect(awaitRes.actionTag).toBe("worker.resource.version.create_config");
    expect(awaitRes.awaitDecision).toBe(true);
    expect(awaitRes.autoApprovable).toBe(false);
  });

  it("escalates _headers/_redirects uploads and falls back to authorized live read when staged files clean up mid-read (Pass 55 Findings 1 & 2)", async () => {
    const editorUserId = await seedOAuthUser("pass55-editor", [
      "offline_access",
      "workers-observability:read",
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass55-regressions");
    const res = await hooks.runPass55ConfigAssetsAndMidReadCleanupScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    // Finding 1: `_headers` and `_redirects` escalate out of code-only auto-approval
    expect(res.codeOnly).toEqual({ tag: "worker.version.upload", autoApprovable: true });
    expect(res.withHeaders).toEqual({ tag: "worker.version.upload_config", autoApprovable: false });
    expect(res.withRedirects).toEqual({ tag: "worker.version.upload_config", autoApprovable: false });
    // Finding 2: mid-read cleanup falls back to authorized live read for both explicit provisional ID and default latest
    for (const run of [res.explicitProvFallback, res.defaultLatestFallback]) {
      expect(run.appliedLive).toBe(true);
      expect(run.content?.versionId).toBe(res.v2Id);
      expect(run.content?.modules.map((m: { filename: string }) => m.filename)).toEqual(["index.js", "helper.js"]);
      expect(run.content?.modules[0]?.content).toContain("v2");
      expect(run.content?.modules[1]?.content).toContain("export const v = 2;");
      expect(run.liveObs.some((d) => d.includes(res.v2Id.slice(0, 8)))).toBe(true);
    }
    // Genuine corruption while upload is still pending still fails closed
    expect(res.stillPendingErr).toMatch(/incomplete or corrupted/i);
  });

  it("refreshes rejected unexpired tokens and rechecks Editor/Admin grants on confirmed 401 during write staging (Pass 56 Finding 1)", async () => {
    const hooks = env.TEST_HOOKS.getByName("pass56-staging-401-refresh");

    // 1. Editor staging (uploadVersion): confirmed 401 refreshes token, preserves Editor grant, and queues upload
    const editorOkUser = await seedOAuthUser("pass56-editor-ok", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const editorOk = await hooks.runPass56Staging401RefreshStep(
      editorOkUser,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      {
        facetSuffix: "561",
        action: "uploadVersion",
        refreshedScope: "offline_access workers-scripts.metadata_read workers-scripts.edit",
      },
    );
    expect(editorOk.stageErr).toBeNull();
    expect(editorOk.rejected401Calls).toBeGreaterThanOrEqual(1);
    expect(editorOk.refreshCalls).toBe(1);
    expect(editorOk.authorizedCalls).toBeGreaterThanOrEqual(1);
    expect(editorOk.queuedCount).toBe(1);
    expect(editorOk.actionTag).toBe("worker.version.upload");

    // 2. Editor staging narrowed on refresh (Editor -> Read-only): rejects and queues 0 cards
    const editorNarrowedUser = await seedOAuthUser("pass56-editor-narrowed", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const editorNarrowed = await hooks.runPass56Staging401RefreshStep(
      editorNarrowedUser,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      {
        facetSuffix: "562",
        action: "uploadVersion",
        refreshedScope: "offline_access workers-scripts.metadata_read",
      },
    );
    expect(editorNarrowed.refreshCalls).toBe(1);
    expect(editorNarrowed.queuedCount).toBe(0);
    expect(editorNarrowed.stageErr).toMatch(/Workers Editor|workers-scripts\.edit/i);

    // 3. Admin staging (deleteScript): confirmed 401 refreshes token, preserves Admin grant, and queues delete
    const adminOkUser = await seedOAuthUser("pass56-admin-ok", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const adminOk = await hooks.runPass56Staging401RefreshStep(
      adminOkUser,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      {
        facetSuffix: "563",
        action: "deleteScript",
        refreshedScope: "offline_access workers-scripts.metadata_read workers-scripts.edit workers-scripts.admin",
      },
    );
    expect(adminOk.stageErr).toBeNull();
    expect(adminOk.rejected401Calls).toBeGreaterThanOrEqual(1);
    expect(adminOk.refreshCalls).toBe(1);
    expect(adminOk.authorizedCalls).toBeGreaterThanOrEqual(1);
    expect(adminOk.queuedCount).toBe(1);
    expect(adminOk.actionTag).toBe("worker.script.delete");

    // 4. Admin staging narrowed on refresh (Admin -> Editor-only): rejects and queues 0 cards
    const adminNarrowedUser = await seedOAuthUser("pass56-admin-narrowed", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const adminNarrowed = await hooks.runPass56Staging401RefreshStep(
      adminNarrowedUser,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      {
        facetSuffix: "564",
        action: "deleteScript",
        refreshedScope: "offline_access workers-scripts.metadata_read workers-scripts.edit",
      },
    );
    expect(adminNarrowed.refreshCalls).toBe(1);
    expect(adminNarrowed.queuedCount).toBe(0);
    expect(adminNarrowed.stageErr).toMatch(/Workers Admin|workers-scripts\.admin/i);
  });

  it("escalates 100-version rollback displacement and surfaces Upload handle on staged upload cards (Pass 57 Findings 1 & 3)", async () => {
    const hooks = env.TEST_HOOKS.getByName("pass57-rollback-window");
    const user = await seedOAuthUser("pass57-user", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const r99 = await hooks.runPass57RollbackWindowStagingStep(
      user,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      { deployableMode: "99", facetSuffix: "571" },
    );
    expect(r99.actionTag).toBe("worker.version.upload");
    expect(r99.cardJson).toContain("Upload handle");
    expect(r99.cardJson).toContain(r99.provisionalVersionId);
    expect(r99.cardJson).not.toContain("Rollback window");
    expect(r99.cardJson).not.toContain("Rollback window impact");

    const r100 = await hooks.runPass57RollbackWindowStagingStep(
      user,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      { deployableMode: "100", facetSuffix: "572" },
    );
    expect(r100.actionTag).toBe("worker.version.upload_config");
    expect(r100.cardJson).toContain("Upload handle");
    expect(r100.cardJson).toContain(r100.provisionalVersionId);
    expect(r100.cardJson).toContain("Rollback window");
    expect(r100.cardJson).toContain(`100-version rollback window is full; uploading will displace deployable version ${r100.oldestId}.`);
    expect(r100.cardJson).not.toContain("Rollback window impact");

    const r404 = await hooks.runPass57RollbackWindowStagingStep(
      user,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      { deployableMode: "404", facetSuffix: "573" },
    );
    expect(r404.actionTag).toBe("worker.version.upload_config");
    expect(r404.cardJson).toContain("Upload handle");
    expect(r404.cardJson).toContain("Rollback window");
    expect(r404.cardJson).toContain("Could not verify the 100-version rollback window; uploading may displace the oldest deployable version.");
    expect(r404.cardJson).not.toContain("Rollback window impact");

    const rMissingItems = await hooks.runPass57RollbackWindowStagingStep(
      user,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      { deployableMode: "missingItems", facetSuffix: "574" },
    );
    expect(rMissingItems.actionTag).toBe("worker.version.upload_config");
    expect(rMissingItems.cardJson).toContain("Upload handle");
    expect(rMissingItems.cardJson).toContain("Rollback window");
    expect(rMissingItems.cardJson).toContain("Could not verify the 100-version rollback window; uploading may displace the oldest deployable version.");
    expect(rMissingItems.cardJson).not.toContain("Rollback window impact");

    const rMixedDisplaced = await hooks.runPass57RollbackWindowStagingStep(
      user,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      { deployableMode: "mixedDisplaced", facetSuffix: "575" },
    );
    expect(rMixedDisplaced.actionTag).toBe("worker.version.upload_config");
    expect(rMixedDisplaced.cardJson).toContain(`100-version rollback window is full; uploading will displace deployable version ${rMixedDisplaced.oldestId}.`);

    const rMixedRetention = await hooks.runPass57RollbackWindowStagingStep(
      user,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      { deployableMode: "mixedNonDeployable", facetSuffix: "576" },
    );
    expect(rMixedRetention.actionTag).toBe("worker.version.upload_config");
    expect(rMixedRetention.cardJson).toContain("Version retention");
    expect(rMixedRetention.cardJson).toContain(`100-version retention window is full; uploading makes older undeployed version ${rMixedRetention.ineligibleId} eligible for deletion.`);
    expect(rMixedRetention.cardJson).not.toContain("Rollback window");

    const rZeroDep100 = await hooks.runPass57RollbackWindowStagingStep(
      user,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      { deployableMode: "zeroDeployable100", facetSuffix: "577" },
    );
    expect(rZeroDep100.actionTag).toBe("worker.version.upload_config");
    expect(rZeroDep100.cardJson).toContain("Version retention");
    expect(rZeroDep100.cardJson).toContain(`100-version retention window is full; uploading makes older undeployed version ${rZeroDep100.oldestId} eligible for deletion.`);
    expect(rZeroDep100.cardJson).not.toContain("Rollback window");
  });

  it("rejects deployment drift during migration validation and keeps inherited config out of upload cards (Pass 60 Findings 1 & 2)", async () => {
    const hooks = env.TEST_HOOKS.getByName("pass60-regressions");
    const user = await seedOAuthUser("pass60-user", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const res = await hooks.runPass60RegressionScenario(user, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    // Finding 2: card description is identical whether or not pinned version has containers/exports, while upload preserves both
    expect(res.withInheritedRes.normalizedCard).toBe(res.withoutInheritedRes.normalizedCard);
    expect(res.withInheritedRes.normalizedCard).toContain("Preserves any existing container and Worker entrypoint export configuration");
    expect(res.withInheritedRes.normalizedCard).not.toContain("Sandbox");
    expect(res.withInheritedRes.uploadedMeta?.["containers"]).toEqual([{ class_name: "Sandbox" }]);
    expect(res.withInheritedRes.uploadedMeta?.["exports"]).toEqual({ api: { type: "worker", cache: { enabled: false } } });

    // Finding 1: deployment drift between baseline check and migration validation read fails closed with 0 POSTs
    expect(res.driftRes.applyErr).toMatch(/active deployment changed after approval/);
    expect(res.driftRes.applyGetDeploymentsCalls).toBe(2);
    expect(res.driftRes.postDeploymentsCalls).toBe(0);
  });

  it("rechecks active deployment after plain-version target reads and normalizes empty package_dependencies (Pass 61 Findings 1 & 2)", async () => {
    const hooks = env.TEST_HOOKS.getByName("pass61-regressions");
    const user = await seedOAuthUser("pass61-user", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const res = await hooks.runPass61RegressionScenario(user, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    // Finding 1: plain-version target read followed by active deployment check rejects drift with 0 POSTs
    expect(res.plainDriftRes.applyErr).toMatch(/active deployment changed after approval/);
    expect(res.plainDriftRes.applyVersionReads).toBe(1);
    expect(res.plainDriftRes.applyDeploymentReads).toBe(1);
    expect(res.plainDriftRes.postDeploymentsCalls).toBe(0);

    // Finding 2: empty package_dependencies matches omitted (auto-approvable), nonempty still forces manual approval + warning
    expect(res.emptyPkgRes.autoApprovable).toBe(true);
    expect(res.emptyPkgRes.normalizedCard).toBe(res.omittedPkgRes.normalizedCard);
    expect(res.emptyPkgRes.normalizedCard).not.toContain("Omitted live settings");
    expect(res.nonemptyPkgRes.autoApprovable).toBe(false);
    expect(res.nonemptyPkgRes.normalizedCard).toContain("Omitted live settings");
  });

  it("validates inherited binding rows and sends normalized compatibility_flags across multipart, JSON fallback, and staged read-back (Pass 62 Findings 1 & 2)", async () => {
    const hooks = env.TEST_HOOKS.getByName("pass62-regressions");
    const editorUser = await seedOAuthUser("pass62-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const adminUser = await seedOAuthUser("pass62-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const res = await hooks.runPass62RegressionScenario(editorUser, adminUser, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Finding 1: malformed live binding row fails closed on code-only upload and requires admin + manual approval on replacement
    expect(res.badBindingRes.codeOnlyErr).toMatch(/binding inventory could not be verified/);
    expect(res.badBindingRes.editorReplaceErr).toMatch(/Workers Admin|workers-scripts\.admin/);
    expect(res.badBindingRes.adminAutoApprovable).toBe(false);

    // Finding 2a: multipart upload with repeated compatibility_flags auto-approves and sends deduplicated flags
    expect(res.multipartFlagsRes.autoApprovable).toBe(true);
    expect(res.multipartFlagsRes.stagedFlags).toEqual(["nodejs_compat"]);
    expect(res.multipartFlagsRes.uploadedFlags).toEqual(["nodejs_compat"]);

    // Finding 2b: 0-version JSON fallback sends normalized deduplicated compatibility_flags and staged read-back matches
    expect(res.jsonFallbackFlagsRes.autoApprovable).toBe(false);
    expect(res.jsonFallbackFlagsRes.stagedFlags).toEqual(["a_flag", "b_flag"]);
    expect(res.jsonFallbackFlagsRes.uploadedFlags).toEqual(["a_flag", "b_flag"]);
  });

  it("rechecks upload baseline after rollback-window lookup and keeps rollback-window card text generic (Pass 63 Findings 1 & 2)", async () => {
    const hooks = env.TEST_HOOKS.getByName("pass63-regressions");
    const user = await seedOAuthUser("pass63-user", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const res = await hooks.runPass63RegressionScenario(user, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Finding 1: deployable=true lookup precedes baseline recheck, catching concurrent version drift before POST
    expect(res.driftRes.applyErr).toMatch(/latest version changed after approval/);
    expect(res.driftRes.applyOrder[0]).toBe("deployable");
    expect(res.driftRes.applyOrder.slice(1).some((c) => c.startsWith("latest-"))).toBe(true);
    expect(res.driftRes.postVersionsCalls).toBe(0);

    // Upload cards disclose rollback-window impact only when full or unverified, distinguishing 99, 100, and 404 states
    expect(res.card99.actionTag).toBe("worker.version.upload_config");
    expect(res.card100.actionTag).toBe("worker.version.upload_config");
    expect(res.card404.actionTag).toBe("worker.version.upload_config");
    expect(res.card99.normalizedCard).not.toContain("Rollback window");
    expect(res.card100.normalizedCard).toContain(`100-version rollback window is full; uploading will displace deployable version ${res.oldestId}.`);
    expect(res.card404.normalizedCard).toContain("Could not verify the 100-version rollback window; uploading may displace the oldest deployable version.");
    expect(res.card100.normalizedCard).not.toBe(res.card99.normalizedCard);
    expect(res.card404.normalizedCard).not.toBe(res.card99.normalizedCard);
    expect(res.card404.normalizedCard).not.toBe(res.card100.normalizedCard);
  });

  it("re-verifies 0-version fallback guards and prefers explicit Worker logs.enabled over shorthand (Pass 65 Findings 1 & 3)", async () => {
    const hooks = env.TEST_HOOKS.getByName("pass65-regressions");
    const user = await seedOAuthUser("pass65-user", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const res = await hooks.runPass65RegressionScenario(user, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Finding 1: 0-version upload refuses before JSON fallback POST when previews_enabled or subdomain.enabled flips mid-flight
    expect(res.previewFlipRes.autoApprovable).toBe(false);
    expect(res.previewFlipRes.applyErr).toMatch(/subdomain settings changed after approval/);
    expect(res.previewFlipRes.modernPostCalls).toBe(0);
    expect(res.subdomainFlipRes.autoApprovable).toBe(false);
    expect(res.subdomainFlipRes.applyErr).toMatch(/subdomain settings changed after approval/);
    expect(res.subdomainFlipRes.modernPostCalls).toBe(0);

    // Finding 3: explicit pinned Worker logs.enabled wins over /settings shorthand when top-level enabled agrees
    expect(res.explicitDisabledLogs).toEqual({ observabilityEnabled: true, logsEnabled: false });
    expect(res.explicitEnabledLogsWhileDisabled).toEqual({ observabilityEnabled: false, logsEnabled: true });
    // Pass 53 invariant preserved: stale Worker with conflicting top-level enabled does not override /settings enabled: false
    expect(res.staleWorkerIgnored).toEqual({ observabilityEnabled: false, logsEnabled: false });
  });

  it("keeps fenced uploads retryable with preserved staged modules until reconciled (Pass 66 Finding 1)", async () => {
    const hooks = env.TEST_HOOKS.getByName("pass66-regressions");
    const user = await seedOAuthUser("pass66-user", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const res = await hooks.runPass66RegressionScenario(user, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Unchanged Worker: fence refusal is retryable (non-terminal), preserves staged modules, and original approval succeeds after reconcile
    expect(res.unchangedRes.fencedErr).toMatch(/fenced because a prior/i);
    expect(res.unchangedRes.postsWhileFenced).toBe(0);
    expect(res.unchangedRes.retryErr).toBeNull();
    expect(res.unchangedRes.postsAfterRetry).toBe(1);
    expect(res.unchangedRes.uploadedText).toBe(res.unchangedRes.expectedBody);
    expect(res.unchangedRes.thirdErr).toBeNull();
    expect(res.unchangedRes.postsAfterThird).toBe(1);

    // Drifted Worker: fence refusal is retryable, then baseline check fails terminally after reconcile without dispatching POST
    expect(res.driftedRes.fencedErr).toMatch(/fenced because a prior/i);
    expect(res.driftedRes.postsWhileFenced).toBe(0);
    expect(res.driftedRes.retryErr).toMatch(/latest version changed after approval/i);
    expect(res.driftedRes.postsAfterRetry).toBe(0);
    expect(res.driftedRes.thirdErr).toMatch(/latest version changed after approval/i);
    expect(res.driftedRes.postsAfterThird).toBe(0);
  });

  it("allows same-connection fence recovery alongside a pending upload and rechecks resolved upload before trimming deployable window (Pass 67 Findings 1 & 3)", async () => {
    const hooks = env.TEST_HOOKS.getByName("pass67-regressions");
    const user = await seedOAuthUser("pass67-user", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const res = await hooks.runPass67RegressionScenario(user, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Finding 1: same connection clears fence without rejecting/re-staging pending upload, blocks duplicate recovery, then retries original upload
    expect(res.sameConnRes.fencedErr).toMatch(/fenced because a prior/i);
    expect(res.sameConnRes.duplicateRecoveryErr).toMatch(/already has a pending mutation \(clearUnknownOutcomeFence\)/i);
    expect(res.sameConnRes.retryErr).toBeNull();
    expect(res.sameConnRes.uploadPosts).toBe(1);
    expect(res.sameConnRes.uploadedText).toBe(res.sameConnRes.expectedBody);

    // Finding 3: upload resolved during deployVersion fetch (already represented in deployable list) keeps all 100 slots
    expect(res.resolvedDuringFetchRes.deployErr).toBeNull();
    expect(res.resolvedDuringFetchRes.stagedSplits).toEqual([
      { versionId: res.resolvedDuringFetchRes.provId, percentage: 50 },
      { versionId: res.resolvedDuringFetchRes.v100, percentage: 50 },
    ]);

    // Finding 3 invariant: unresolved upload still reserves 1 slot and rejects the displaced 100th version
    expect(res.unresolvedDuringFetchRes.deployErr).toMatch(/not in the deployable versions list/i);
    expect(res.unresolvedDuringFetchRes.stagedSplits).toBeNull();
  });

  it("normalizes uppercase provider version UUIDs in rollbackDeployment and DO migration checks (Pass 68 Finding 2)", async () => {
    const hooks = env.TEST_HOOKS.getByName("pass68-regressions");
    const user = await seedOAuthUser("pass68-user", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const res = await hooks.runPass68RegressionScenario(user, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.rollbackErr).toBeNull();
    expect(res.rollbackVersionId).toBe(res.v1Lower);
    expect(res.deployErr).toBeNull();
    expect(res.deploySplits).toEqual([
      { versionId: res.v1Lower, percentage: 50 },
      { versionId: res.v2Lower, percentage: 50 },
    ]);
  });

  it("keeps single-mutation fence and upload read-back active for interrupted staged journal entries (Pass 69 Finding 1)", async () => {
    const hooks = env.TEST_HOOKS.getByName("pass69-regressions");
    const user = await seedOAuthUser("pass69-user", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const res = await hooks.runPass69RegressionScenario(user, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.subdomainErrWhileStaged).toMatch(/unconfirmed staged mutation \(uploadVersion\)/i);
    expect(res.chainedDeployErrWhileStaged).toMatch(/unconfirmed staged mutation \(uploadVersion\)/i);
    expect(res.readBackByIdErr).toMatch(/has not been created yet|has not been uploaded yet/i);
    expect(res.readBackLatestContent).not.toContain("staged-p69");
    expect(res.listedVersionIds).not.toContain(res.provId);
    expect(res.subdomainErrAfterReject).toBeNull();
  });

  it("reconciles no-card interrupted staged writes and paginates short previous pages with pending uploads (Pass 70 Findings 1 & 2)", async () => {
    const hooks = env.TEST_HOOKS.getByName("pass70-regressions");
    const user = await seedOAuthUser("pass70-user", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const res = await hooks.runPass70RegressionsScenario(user, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.f1a.allocsBeforeCount).toBeGreaterThan(0);
    expect(res.f1a.blockedSubdomainErr).toMatch(/unconfirmed staged mutation \(uploadVersion\).*reconcileStagedSubmission/i);
    expect(res.f1a.firstRecStatus).toBe("submitted");
      expect(res.f1a.recActionKind).toEqual({ tag: "worker.reconcile_staged_submission", label: "Reconcile Staged Submission" });
    expect(res.f1a.recAutoApprovable).toBe(false);
    expect(res.f1a.dupRecErr).toMatch(/already has a pending mutation \(reconcileStagedSubmission\)/i);
    expect(res.f1a.listedWhileRecPending).not.toContain(res.f1a.provId);
    expect(res.f1a.allocsAfterCount).toBe(0);
    expect(res.f1a.afterClearRecStatus).toBe("no_staged");
    expect(res.f1a.lateOrigApplyErr).toMatch(/Cleared unconfirmed staged submission/i);
    expect(res.f1a.subQueuedCount).toBe(1);

    expect(res.f1b.staleRecApplyErr).toMatch(/no longer has the expected unconfirmed staged submission/i);
    expect(res.f1b.afterApplyRecStatus).toBe("no_staged");

    expect(res.f2.shortP3First).toEqual([res.f2.v6, res.f2.v7, res.f2.v8]);
    expect(res.f2.shortP1).toEqual([res.f2.provId, res.f2.v1, res.f2.v2]);
    expect(res.f2.shortP2).toEqual([res.f2.v3, res.f2.v4, res.f2.v5]);
    expect(res.f2.shortP3).toEqual([res.f2.v6, res.f2.v7, res.f2.v8]);
    expect(res.f2.shortP4).toEqual([]);
    expect(res.f2.fullP1).toEqual([res.f2.provId, res.f2.v1, res.f2.v2]);
    expect(res.f2.fullP2).toEqual([res.f2.v3, res.f2.v4]);

    const legacyObsUser = await seedOAuthUser("pass71-legacy-obs", ["offline_access", "workers-observability.read"]);
    const obsReconnect = await hooks.verifyLegacyObservabilityReconnectScopes(legacyObsUser);
    expect(obsReconnect.scopes).toContain("workers-observability.read");
    expect(obsReconnect.scopes).toContain("workers-scripts.metadata_read");
    expect(obsReconnect.scopes).not.toContain("workers-scripts.edit");
  });

  it("bounds pending listVersions pagination and falls back or fails closed on legacy 404 in getSettings/listVersions (Pass 73 Findings 1 & 2)", async () => {
    const editorUserId = await seedOAuthUser("pass73-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass73-regressions");
    const res = await hooks.runPass73RegressionsScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    expect(res.f1.page6Err).toMatch(/Cannot paginate beyond page 5 while an upload is pending/i);
    expect(res.f1.page100Err).toMatch(/Cannot paginate beyond page 5 while an upload is pending/i);
    expect(res.f1.hitsDuringRejectedPages).toBe(0);

    const workerSub = `account/${ACCOUNT_ID}/worker/${res.f2.w2Id}`;
    const versionSub = `account/${ACCOUNT_ID}/worker/${res.f2.w2Id}/version/${res.f2.v1}`;
    const versionsSub = `account/${ACCOUNT_ID}/worker-versions/${res.f2.w2Id}`;
    expect(res.f2.modernSettings.compatibilityDate).toBe("2026-01-20");
    expect(res.f2.modernSettings.compatibilityFlags).toEqual(["nodejs_compat"]);
    expect(res.f2.modernSettings.usageModel).toBe("standard");
    expect(res.f2.modernSettings.observabilityEnabled).toBe(true);
    expect(res.f2.modernSettings.logsEnabled).toBe(false);
    expect(res.f2.modernSettings.bindings).toEqual([{ name: "MY_KV", type: "kv_namespace" }]);
    expect(res.f2.modernSettingsSubresources).toEqual([workerSub, versionsSub, versionSub]);
    expect(res.f2.modernVersions).toHaveLength(1);
    expect(res.f2.modernVersions[0]?.id).toBe(res.f2.v1);
    expect(res.f2.modernVersions[0]?.tag).toBe("v7");
    expect(res.f2.modernVersionsSubresources).toEqual([workerSub, versionsSub]);
    expect(res.f2.modernUnfilteredVersions).toHaveLength(1);
    expect(res.f2.modernUnfilteredVersions[0]?.id).toBe(res.f2.v1);
    expect(res.f2.modernUnfilteredSubresources).toEqual([workerSub, versionsSub]);
    expect(res.f2.filteredModernErr).toMatch(/filtered version history \(deployable=true\) is unavailable; call listVersions\(\)/i);
    expect(res.f2.filteredModernVersions).toHaveLength(0);
    expect(res.f2.filteredModernSubresources).toEqual([workerSub, versionsSub]);
    expect(res.f2.missingDetailSettingsErr).toMatch(/has uploaded versions, but settings were unavailable/i);
    expect(res.f2.emptySettings.bindings).toEqual([]);
    expect(res.f2.emptySettingsDesc).toMatch(/no uploaded versions yet/i);
    expect(res.f2.emptySettingsSubresources).toEqual([workerSub, versionsSub]);
    expect(res.f2.emptyVersions).toEqual([]);
    expect(res.f2.emptyVersionsSubresources).toEqual([workerSub, versionsSub]);
    expect(res.f2.emptyUnfilteredVersions).toEqual([]);
    expect(res.f2.emptyFilteredVersions).toEqual([]);

    expect(res.f2.both404SettingsErr).toMatch(/settings returned 404 and version history could not be verified/i);
    expect(res.f2.both404VersionsErr).toMatch(/version history is unavailable/i);
    expect(res.f2.both404UnfilteredErr).toMatch(/version history is unavailable/i);
    expect(res.f2.both404FilteredErr).toMatch(/filtered version history \(deployable=true\) is unavailable/i);
  });

  it("rechecks Admin grant before deleteScript dispatch on mid-baseline reconnect and retires orphaned provisional dependents on unknown-outcome recovery (Pass 78 Findings 1 & 2)", async () => {
    const adminNarrowUserId = await seedOAuthUser("pass78-admin-narrow");
    const adminRotateUserId = await seedOAuthUser("pass78-admin-rotate");
    const editorUserId = await seedOAuthUser("pass78-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    // Wire TestConnectCallback on both Admin UserAccounts so prepareReconnect -> acceptAuthCode -> commitReconnect runs end-to-end.
    for (const [label, userId] of [
      ["pass78-narrow", adminNarrowUserId],
      ["pass78-rotate", adminRotateUserId],
    ] as const) {
      await runInDurableObject(env.USER_ACCOUNT.get(env.USER_ACCOUNT.idFromString(userId)), (_account, state) => {
        const exports = state.exports as unknown as {
          TestConnectCallback(opts: { props: { label: string } }): unknown;
        };
        state.storage.kv.put("callback", exports.TestConnectCallback({ props: { label } }));
      });
    }

    const adminPass83UserId = await seedOAuthUser("pass83-admin");
    const hooks = env.TEST_HOOKS.getByName("pass78-regressions");
    const res = await hooks.runPass78RegressionsScenario(adminNarrowUserId, adminRotateUserId, editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      adminUserId: adminPass83UserId,
    });

    // Finding 1a: narrowed Admin -> Editor-only reconnect during paused baseline read blocks DELETE dispatch cleanly.
    expect(res.apply1a.deleteRes).toEqual({ scriptName: `${SCRIPT_NAME}-p78-1a`, status: "submitted" });
    expect(res.apply1a.applyErr).toMatch(/Workers Admin/i);
    expect(res.apply1a.deleteCalls).toBe(0);
    expect(res.apply1a.fenceAfter).toBeNull();

    // Finding 1b: Admin reconnect rotating token during paused baseline read restarts attempt and sends DELETE only with rotated token.
    expect(res.apply1b.applyErr).toBeNull();
    expect(res.apply1b.deleteAuthHeaders).toEqual(["Bearer rotated-admin-token"]);
    expect(res.apply1b.versionsCalls).toBeGreaterThanOrEqual(2);

    // Finding 2a: clearing upload unknown-outcome lock fails orphaned dependent deployVersion so replacement can be staged immediately.
    expect(res.f2a.uploadApplyErr).toMatch(/outcome|500|transient/i);
    expect(res.f2a.fenceBeforeAction).toBe("uploadVersion");
    expect(res.f2a.indetReconcileErr).toMatch(/clearUnknownOutcomeFence/i);
    expect(res.f2a.clearStatus).toBe("submitted");
    expect(res.f2a.fenceAfterClear).toBeNull();
    expect(res.f2a.staleDeployApplyErr).toMatch(/listVersions\(\)/);
    expect(res.f2a.staleDeployApplyErr).toMatch(/restage deployVersion/i);
    expect(res.f2a.deployCallsBeforeReplacement).toBe(0);
    expect(res.f2a.deployedIds).toEqual([res.v2]);
    expect(res.f2a.rejectStaleErr).toBeNull();

    // Finding 2b: cross-session lock clear -> Session A's clearUnknownOutcomeFence() still retires its orphaned dependent.
    expect(res.f2b.clearStatusA).toBe("no_lock");
    expect(res.f2b.staleApplyErrA).toMatch(/listVersions\(\)/);
    expect(res.f2b.replacementStaged).toBe(true);

    // Pass 80 Finding 1: atomic token + authority RPC on UserAccount.
    expect(res.atomicAdmin).toEqual({
      token: "rotated-admin-token",
      hasGrant: true,
      authority: "cf-user:cf-user-1",
    });
    expect(res.atomicEditor).toEqual({
      token: "rotated-admin-token",
      hasGrant: true,
      authority: "cf-user:cf-user-1",
    });

    // Pass 80 Finding 2: staged first upload on pending-creation Worker is readable before applyCreation.
    expect(res.pendingRead.versionDetail).toMatchObject({
      id: res.pendingRead.versionId,
      message: "initial staged upload",
      tag: "v0-staged",
      compatibilityFlags: ["nodejs_compat"],
      bindings: [{ name: "ENV", type: "plain_text" }],
    });
    expect(res.pendingRead.contentByHandle).toMatchObject({
      scriptName: `${SCRIPT_NAME}-p80-pending`,
      versionId: res.pendingRead.versionId,
      mainModule: "index.js",
      modules: [
        expect.objectContaining({
          filename: "index.js",
          content: "export default { fetch() { return new Response('pending-v1'); } };",
        }),
      ],
    });
    expect(res.pendingRead.contentDefault).toEqual(res.pendingRead.contentByHandle);
    expect(res.pendingRead.obsTitles).toHaveLength(3);
    expect(res.pendingRead.obsSubresources).toEqual([undefined, undefined, undefined]);
    expect(res.pendingRead.unboundSettingsErr).toMatch(/not been created yet/i);
    expect(res.pendingRead.unboundVersionErr).toMatch(/not been created yet/i);

    // Pass 81 Finding 2: malformed/null binding rows are skipped in getSettings() and getVersion() without throwing.
    expect(res.malformedRead.settingsBindings).toEqual([{ name: "KV", type: "kv_namespace" }]);
    expect(res.malformedRead.versionBindings).toEqual([{ name: "KV", type: "kv_namespace" }]);

    // Pass 81 Finding 1: mid-read reconnect narrowing Workers Admin -> Editor refuses to clear Admin mutation lock.
    expect(res.narrowClearErr).toMatch(/Workers Admin/i);
    expect(res.fenceAfterNarrow?.actionLabel).toBe("deleteScript");

    // Pass 82 Finding 1: uploadVersion refuses pending DO migrations on undeployed baseline, allows already-deployed baseline.
    expect(res.pendingMigRes.err).toMatch(/pending Durable Object migrations/i);
    expect(res.pendingMigRes.queuedCount).toBe(0);
    expect(res.deployedMigRes).toEqual({ hasVersionId: true, queuedCount: 1 });
    // Pass 82 Finding 2: failed mutation lease release retries against real UserAccount DO in workerd without leaving a fence.
    expect(res.releaseRetryRes).toEqual({
      firstRetryRes: "first-ok",
      releaseAttempts: 2,
      fenceAfterRetry: null,
      secondWriteAfterRetry: "second-ok",
    });

    // Pass 83 Finding 1: /deployments 404 fails closed on non-empty Workers during staging and apply,
    // while confirmed empty deployments (200 []) and 0-version Workers (empty + 404) succeed through TestHooks DO.
    expect(res.dep404NonEmptyStageRes.delErr).toMatch(/active deployment could not be verified/i);
    expect(res.dep404NonEmptyStageRes.deployErr).toMatch(/active deployment could not be verified/i);
    expect(res.dep404NonEmptyStageRes.queuedCount).toBe(0);
    expect(res.dep404ApplyRes.queuedCount).toBe(1);
    expect(res.dep404ApplyRes.applyErr).toMatch(/active deployment could not be verified/i);
    expect(res.dep404ApplyRes.deleteCalls).toBe(0);
    expect(res.dep200EmptyRes).toEqual({ queuedCount: 1, deleteCalls: 1 });
    expect(res.dep404ZeroVerRes).toEqual({ queuedCount: 1, deleteCalls: 1 });

    // Pass 83 Finding 2: selective removeBindings preserves secrets without Admin for non-secret removal,
    // requires Admin for secret removal, and emits explicit inherit bindings without keep_bindings.
    expect(res.removeBindingsRes.missingErr).toMatch(/does not exist on the current version/i);
    expect(res.removeBindingsRes.secretByEditorErr).toMatch(/Workers Admin permission/i);
    expect(res.removeBindingsRes.editorAutoApproved).toBe(false);
    expect(res.removeBindingsRes.adminAutoApproved).toBe(false);
    expect(res.removeBindingsRes.pendingBindings).toEqual([
      { name: "NEW_VAR", type: "plain_text" },
      { name: "KEEP_KV", type: "kv_namespace" },
      { name: "STRIPE_API_KEY", type: "secret_text" },
    ]);
    expect(res.removeBindingsRes.uploads).toEqual([
      {
        url: "?bindings_inherit=strict",
        hasKeepBindings: false,
        bindings: [
          { name: "NEW_VAR", type: "plain_text", text: "added" },
          { name: "KEEP_KV", type: "inherit" },
          { name: "STRIPE_API_KEY", type: "inherit" },
        ],
      },
      {
        url: "?bindings_inherit=strict",
        hasKeepBindings: false,
        bindings: [
          { name: "OLD_VAR", type: "inherit" },
          { name: "KEEP_KV", type: "inherit" },
        ],
      },
    ]);

    // Pass 84: preserve assets binding and keep_assets bundle independently during selective removal.
    expect(res.assetsSelectiveRemoveRes.keepAssetsAutoApproved).toBe(false);
    expect(res.assetsSelectiveRemoveRes.dropAssetsAutoApproved).toBe(false);
    expect(res.assetsSelectiveRemoveRes.keepAssetsPendingBindings).toEqual([
      { name: "ASSETS", type: "assets" },
      { name: "KEEP_KV", type: "kv_namespace" },
      { name: "STRIPE_API_KEY", type: "secret_text" },
    ]);
    expect(res.assetsSelectiveRemoveRes.dropAssetsPendingBindings).toEqual([
      { name: "OLD_VAR", type: "plain_text" },
      { name: "KEEP_KV", type: "kv_namespace" },
      { name: "STRIPE_API_KEY", type: "secret_text" },
    ]);
    expect(res.assetsSelectiveRemoveRes.uploads).toEqual([
      {
        url: "?bindings_inherit=strict",
        keepAssets: true,
        hasKeepBindings: false,
        bindings: [
          { name: "ASSETS", type: "assets" },
          { name: "KEEP_KV", type: "inherit" },
          { name: "STRIPE_API_KEY", type: "inherit" },
        ],
      },
      {
        url: "?bindings_inherit=strict",
        keepAssets: true,
        hasKeepBindings: false,
        bindings: [
          { name: "OLD_VAR", type: "inherit" },
          { name: "KEEP_KV", type: "inherit" },
          { name: "STRIPE_API_KEY", type: "inherit" },
        ],
      },
    ]);

  });

  it("inherits only pinned-version bindings during selective removal and resolves active deployment in getSettings() fallback (Pass 85 Findings 1 & 2)", async () => {
    const editorUserId = await seedOAuthUser("pass85-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const seedObserverWithToken = async (label: string, token: string): Promise<string> => {
      const id = env.USER_ACCOUNT.idFromName(`prod-${label}`);
      await runInDurableObject(env.USER_ACCOUNT.get(id), (account, state) => {
        state.storage.kv.put("refreshToken", `refresh-${label}`);
        state.storage.kv.put("accessToken", { token, expires: Date.now() + 3_600_000 });
        state.storage.kv.put("grantedScopes", ["offline_access", "workers-scripts.metadata_read"]);
        state.storage.kv.put("identity", { id: `cf-user-${label}`, email: `${label}@example.com`, displayName: label });
        void account;
      });
      return id.toString();
    };
    const activeOnlyObserverUserId = await seedObserverWithToken("pass85-active-only", "oauth-p85-active-only");
    const draftOnlyObserverUserId = await seedObserverWithToken("pass85-draft-only", "oauth-p85-draft-only");
    const hooks = env.TEST_HOOKS.getByName("pass85-regressions");
    const res = await hooks.runPass85RegressionsScenario(
      editorUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
      { activeOnlyObserverUserId, draftOnlyObserverUserId },
    );

    // Pass 85 Finding 1: selective removal inherits only pinned-version bindings, never stale deployed-only secrets.
    expect(res.staleSecretRemoveRes.removeStaleErr).toMatch(/does not exist on the current version/i);
    expect(res.staleSecretRemoveRes.overwriteStaleErr).toMatch(/Workers Admin permission/i);
    expect(res.staleSecretRemoveRes.pendingBindings).toEqual([
      { name: "KEEP_KV", type: "kv_namespace" },
      { name: "PINNED_SECRET", type: "secret_text" },
    ]);
    expect(res.staleSecretRemoveRes.uploads).toEqual([
      {
        url: "?bindings_inherit=strict",
        bindings: [
          { name: "KEEP_KV", type: "inherit" },
          { name: "PINNED_SECRET", type: "inherit" },
        ],
      },
    ]);

    // Pass 85 Finding 2: getSettings() legacy 404 fallback uses the active 100% deployment, never draft latest uploaded version, and fails closed on split/empty/404 deployments.
    expect(res.activeSettingsRes.active.compatibilityDate).toBe("2026-01-10");
    expect(res.activeSettingsRes.active.bindings).toEqual([{ name: "ACTIVE_KV", type: "kv_namespace" }]);
    expect(JSON.parse(res.activeSettingsRes.active.runtimeSettingsJson)).toEqual({ limits: { cpu_ms: 50 } });
    expect(res.activeSettingsRes.activeSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker/${res.activeSettingsRes.workerId}`,
      `account/${ACCOUNT_ID}/worker-versions/${res.activeSettingsRes.workerId}`,
      `account/${ACCOUNT_ID}/worker/${res.activeSettingsRes.workerId}/version/${res.activeSettingsRes.activeVersionId}`,
    ]);
    expect(res.activeSettingsRes.activeAllowedObserverIds).toEqual(["active-only"]);
    expect(res.activeSettingsRes.splitErr).toMatch(/single 100% version/i);
    expect(res.activeSettingsRes.emptyErr).toMatch(/no active deployment/i);
    expect(res.activeSettingsRes.notFoundErr).toMatch(/active deployment could not be verified/i);

    // Pass 87 Finding 1: listVersions({ deployable: true }) always queries the 100-version deployable window before, during, and after upload.
    expect(res.deployableWindowRes.beforeLen).toBe(100);
    expect(res.deployableWindowRes.beforeLastId).toBe(res.deployableWindowRes.oldestId);
    expect(res.deployableWindowRes.beforePagedLen).toBe(100);
    expect(res.deployableWindowRes.plainPageLen).toBe(20);
    expect(res.deployableWindowRes.duringLen).toBe(100);
    expect(res.deployableWindowRes.duringFirstId).toBe(res.deployableWindowRes.provId);
    expect(res.deployableWindowRes.duringLastId).toBe(res.deployableWindowRes.secondOldestId);
    expect(res.deployableWindowRes.afterLen).toBe(100);
    expect(res.deployableWindowRes.afterFirstId).toBe(res.deployableWindowRes.uploadedId);
    expect(res.deployableWindowRes.afterLastId).toBe(res.deployableWindowRes.secondOldestId);
    expect(res.deployableWindowRes.afterPagedLen).toBe(100);
    expect(res.deployableWindowRes.undeployedRollbackErr).toMatch(/has not been deployed/i);
    expect(res.deployableWindowRes.rollbackTarget).toBe(res.deployableWindowRes.secondOldestId);
    expect(res.deployableWindowRes.deployableQueriesPerPage.length).toBeGreaterThanOrEqual(5);
    expect(res.deployableWindowRes.deployableQueriesPerPage.every((p) => p === "100")).toBe(true);
    expect(res.deployableWindowRes.deploymentQueriesPerPage.length).toBeGreaterThanOrEqual(2);
    expect(res.deployableWindowRes.deploymentQueriesPerPage.every((p) => p === "100")).toBe(true);

    // Pass 88 & Pass 89 Finding 1: static-asset Workers require manual approval with explicit _headers/_redirects drop warning on the approval card; non-asset Workers auto-approve without static-asset warnings.
    expect(res.assetsHeaderRulesRes.assetsAutoApprovable).toBe(false);
    expect(res.assetsHeaderRulesRes.assetsKeepFlag).toBe(true);
    expect(res.assetsHeaderRulesRes.assetsCardJson).toContain("Static assets");
    expect(res.assetsHeaderRulesRes.assetsCardJson).toMatch(/_headers\/_redirects/i);
    expect(res.assetsHeaderRulesRes.assetsCardJson).toMatch(/keep_assets preserves only the asset bundle and assets\.config/i);
    expect(res.assetsHeaderRulesRes.plainAutoApprovable).toBe(true);
    expect(res.assetsHeaderRulesRes.plainCardJson).not.toContain("Static assets");
    expect(res.assetsHeaderRulesRes.plainCardJson).not.toMatch(/_headers|_redirects/);

    // Pass 90 Finding 1 + Pass 127 Finding 1: uploadVersion authorizes only Worker metadata actually exposed on cards; getVersion(handle) authorizes full stored sourceSubresources.
    expect(res.uploadAuthRes.deniedErr).toMatch(/Observer access denied/i);
    expect(res.uploadAuthRes.deniedActionsCount).toBe(0);
    expect(res.uploadAuthRes.filesAfterDeniedCount).toBe(0);
    expect(res.uploadAuthRes.allowedObsSubresources).toEqual([
      [
        `account/${ACCOUNT_ID}/worker/${res.uploadAuthRes.w90AuthId}`,
        `account/${ACCOUNT_ID}/worker/${res.uploadAuthRes.w90AuthId}/version/00000001-0001-4000-8000-000000000001`,
        `account/${ACCOUNT_ID}/worker/${res.uploadAuthRes.w90AuthId}/legacy-version-exact/00000001-0001-4000-8000-000000000001`,
      ],
    ]);
    expect(res.uploadAuthRes.allowedReadObsSubresources).toEqual([
      [
        `account/${ACCOUNT_ID}/worker/${res.uploadAuthRes.w90AuthId}`,
        `account/${ACCOUNT_ID}/worker/${res.uploadAuthRes.w90AuthId}/version/00000001-0001-4000-8000-000000000001`,
        `account/${ACCOUNT_ID}/worker/${res.uploadAuthRes.w90AuthId}/legacy-version-exact/00000001-0001-4000-8000-000000000001`,
      ],
    ]);
    expect(res.uploadAuthRes.zeroDeniedErr).toMatch(/Observer access denied/i);
    expect(res.uploadAuthRes.zeroDeniedActionsCount).toBe(0);
    expect(res.uploadAuthRes.zeroAllowedObsSubresources).toEqual([
      [
        `account/${ACCOUNT_ID}/worker/${res.uploadAuthRes.w90ZeroId}`,
        `account/${ACCOUNT_ID}/worker-versions/${res.uploadAuthRes.w90ZeroId}`,
      ],
    ]);

    // Pass 90 Finding 2: getScriptContent() requests include=modules,sourcemaps in both live read paths so .map modules remain readable after upload resolves.
    expect(res.sourceMapRes.stagedDefaultMap).toMatchObject({
      filename: "index.js.map",
      contentType: "application/source-map",
      isBinary: false,
      content: res.sourceMapRes.expectedMapJson,
    });
    expect(res.sourceMapRes.stagedExplicitMap).toMatchObject({
      filename: "index.js.map",
      contentType: "application/source-map",
      isBinary: false,
      content: res.sourceMapRes.expectedMapJson,
    });
    expect(res.sourceMapRes.liveIncludeParams).toEqual(["modules,sourcemaps", "modules,sourcemaps"]);
    expect(res.sourceMapRes.liveDefaultMap).toMatchObject({
      filename: "index.js.map",
      contentType: "application/source-map",
      isBinary: false,
      content: res.sourceMapRes.expectedMapJson,
    });
    expect(res.sourceMapRes.liveExplicitMap).toMatchObject({
      filename: "index.js.map",
      contentType: "application/source-map",
      isBinary: false,
      content: res.sourceMapRes.expectedMapJson,
    });

    // Pass 91 Finding 1 + Pass 93 Finding 2: carry /settings compatibility_date when verified to match latest version; fail closed otherwise.
    expect(res.compatDateRes.activeAutoApprovable).toBe(true);
    expect(res.compatDateRes.carriedDateSent).toBe("2026-01-15");
    expect(res.compatDateRes.staleErr).toMatch(/compatibility_date could not be verified.*Pass compatibilityDate explicitly/i);
    expect(res.compatDateRes.staleAutoApprovable).toBe(false);

    // Pass 91 Finding 2 + Pass 95 Finding 1: bounded deployment-history pagination accepts page-2 rollback targets (with or without result_info totals) and distinguishes truncated/stalled history.
    expect(res.depHistoryRes.page2RollbackVersionId).toBe(res.depHistoryRes.expectedPage2TargetId);
    expect(res.depHistoryRes.p91PagesRequested).toContain(2);
    expect(res.depHistoryRes.undeployedErr).toMatch(/has not been deployed/i);
    expect(res.depHistoryRes.truncatedErr).toMatch(/deployment history is truncated/i);
    expect(res.depHistoryRes.shortPage2RollbackVersionId).toBe(res.depHistoryRes.expectedPage2TargetId);
    expect(res.depHistoryRes.shortPagesRequested).toContain(2);
    expect(res.depHistoryRes.shortUndeployedErr).toMatch(/has not been deployed/i);
    expect(res.depHistoryRes.shortStuckErr).toMatch(/deployment history is truncated/i);

  });

  it("preserves legacy version limits.subrequests and handles omitted subdomain flags on pending-creation upload (Pass 92 Findings 1 & 2)", async () => {
    const editorUserId = await seedOAuthUser("pass92-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const adminUserId = await seedOAuthUser("pass92-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass92-regressions");
    const res = await hooks.runPass92RegressionsScenario(editorUserId, adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(JSON.parse(res.legacyLimitsRes.getVersionLimitsJson)).toEqual({ cpu_ms: 50, subrequests: 1000 });
    expect(JSON.parse(res.legacyLimitsRes.replayedLimitsJson)).toEqual({ cpu_ms: 50, subrequests: 1000 });
    expect(JSON.parse(res.legacyLimitsRes.replaySubresourcesJson)).toContain(res.legacyLimitsRes.expectedLegacySubresource);
    expect(res.legacyLimitsRes.autoApprovable).toBe(true);
    expect(JSON.parse(res.legacyLimitsRes.uploadedLimitsJson)).toEqual({ cpu_ms: 50, subrequests: 1000 });
    expect(res.legacyLimitsRes.conflictErr).toMatch(/disagree on runtime limits\.cpu_ms/i);

    expect(res.pendingCreateOmittedSubRes.stagedAutoApprovable).toBe(false);
    expect(res.pendingCreateOmittedSubRes.stagedDescJson).toMatch(/cannot verify Worker preview URLs are disabled|preview URLs/i);
    expect(res.pendingCreateOmittedSubRes.applyErr).toBeNull();
    expect(res.pendingCreateOmittedSubRes.uploadedAfterCreate).toBe(true);

    // Pass 95 Finding 2 + Pass 96 Finding 2: keep caller split order in unguarded return value and approval card, and align active canary version order only in outbound POST /deployments payload.
    const v1 = "00000001-0001-4000-8000-000000000001";
    const v2 = "00000002-0002-4000-8000-000000000002";
    const v3 = "00000003-0003-4000-8000-000000000003";
    expect(JSON.parse(res.canaryOrderRes.sameReturnedJson)).toEqual([
      { versionId: v2, percentage: 20 },
      { versionId: v1, percentage: 80 },
    ]);
    expect(res.canaryOrderRes.sameCardJson).toContain(`${v2} (20%), ${v1} (80%)`);
    expect(JSON.parse(res.canaryOrderRes.changedReturnedJson)).toEqual([
      { versionId: v2, percentage: 50 },
      { versionId: v3, percentage: 50 },
    ]);
    expect(JSON.parse(res.canaryOrderRes.sentBodiesJson)).toEqual([
      { strategy: "percentage", versions: [{ version_id: v1, percentage: 80 }, { version_id: v2, percentage: 20 }] },
      { strategy: "percentage", versions: [{ version_id: v2, percentage: 50 }, { version_id: v3, percentage: 50 }] },
    ]);
    // Pass 96 Finding 1: preserve legacy resources.script_runtime.exports in multipart metadata and refuse modern/legacy disagreement.
    expect(res.legacyExportsRes.autoApprovable).toBe(true);
    expect(JSON.parse(res.legacyExportsRes.uploadedExportsJson)).toEqual({
      api: { type: "worker", cache: { enabled: false } },
    });
    expect(res.legacyExportsRes.conflictErr).toMatch(/disagree on runtime exports/);
    // Pass 96 Finding 3: Worker picker 10023 refusal emits read-only guidance without Workers Scripts Write / Admin.
    expect(res.picker10023Res.err).toContain("workers-scripts.metadata_read");
    expect(res.picker10023Res.err).toContain("workers-scripts.content_read");
    expect(res.picker10023Res.err).not.toContain("Workers Scripts Write");
    expect(res.picker10023Res.err).not.toContain("workers-scripts.edit");
    expect(res.picker10023Res.err).not.toContain("Workers Admin");
    expect(res.picker10023Res.err).not.toContain("workers-scripts.admin");
  });

  it("rejects legacy connection gaining pinned Cloudflare identity during preflight or 401 refresh without dispatching (Pass 100 Finding 1)", async () => {
    const seedLegacyAdminUser = async (label: string): Promise<string> => {
      const id = env.USER_ACCOUNT.idFromName(`prod-${label}`);
      await runInDurableObject(env.USER_ACCOUNT.get(id), (account, state) => {
        state.storage.kv.put("refreshToken", `refresh-${label}`);
        state.storage.kv.put("accessToken", { token: `oauth-${label}`, expires: Date.now() + 3_600_000 });
        state.storage.kv.put("grantedScopes", [
          "offline_access",
          "workers-scripts.metadata_read",
          "workers-scripts.edit",
          "workers-scripts.admin",
        ]);
        const doExports = state.exports as unknown as { TestConnectCallback(opts: { props: { label: string } }): unknown };
        state.storage.kv.put("callback", doExports.TestConnectCallback({ props: { label } }));
        // Deliberately omit `identity` to model a legacy unpinned connection.
        void account;
      });
      return id.toString();
    };
    const legacyPreflightUserId = await seedLegacyAdminUser("p100-preflight");
    const legacy401UserId = await seedLegacyAdminUser("p100-401");
    const hooks = env.TEST_HOOKS.getByName("pass100-authority-fence-race");
    const res = await hooks.runPass100AuthorityFenceRaceScenario(legacyPreflightUserId, legacy401UserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.resA.applyErr).toMatch(/approved under a different connection authority/i);
    expect(res.resA.deleteCalls).toBe(0);
    expect(res.resA.rawFence).toBeNull();
    expect(res.resB.applyErr).toMatch(/approved under a different connection authority/i);
    expect(res.resB.deleteCalls).toBe(1);
  });

  it("reconciles /settings per-entrypoint exports on verified code-only uploads and fails closed when unverified or conflicting (Pass 101 Finding 1)", async () => {
    const editorUserId = await seedOAuthUser("p101-exports-editor", ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit"]);
    const hooks = env.TEST_HOOKS.getByName("pass101-settings-exports-reconcile");
    const res = await hooks.runPass101SettingsExportsReconcileScenario(editorUserId, { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME });
    expect(res.verifiedRes.autoApprovable).toBe(true);
    expect(JSON.parse(res.verifiedRes.uploadedExportsJson)).toEqual({ api: { type: "worker", cache: { enabled: true } } });
    expect(res.unverifiedErr).toMatch(/runtime settings \(exports\) could not be verified against \/settings/i);
    expect(res.conflictErr).toMatch(/version and \/settings responses disagree on runtime exports/i);
  });

  it("treats omitted compatibility_flags as empty list when reconciling modern and legacy version responses (Pass 102 Finding 1)", async () => {
    const editorUserId = await seedOAuthUser("p102-flags-editor", ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit"]);
    const hooks = env.TEST_HOOKS.getByName("pass102-compat-flags-omission-reconcile");
    const res = await hooks.runPass102CompatFlagsOmissionReconcileScenario(editorUserId, { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME });
    expect(res.modOmitErr).toMatch(/modern and legacy version responses disagree on runtime compatibility_flags/i);
    expect(res.legOmitErr).toMatch(/modern and legacy version responses disagree on runtime compatibility_flags/i);
    expect(res.agreeRes.autoApprovable).toBe(true);
    expect(JSON.parse(res.agreeRes.uploadedFlagsJson)).toEqual([]);
  });

  it("uses legacy version runtime fields on modern-version 404 and refuses upload when /settings cannot be tied to latest version (Pass 103 Finding 1)", async () => {
    const editorUserId = await seedOAuthUser("p103-legacy-fallback", ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit", "workers-scripts.admin"]);
    const hooks = env.TEST_HOOKS.getByName("pass103-legacy-fallback-runtime");
    const res = await hooks.runPass103LegacyFallbackRuntimeScenario(editorUserId, { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME });
    expect(res.verifiedRes.autoApprovable).toBe(false);
    const meta = JSON.parse(res.verifiedRes.uploadedMetaJson) as Record<string, unknown>;
    expect(meta["limits"]).toEqual({ cpu_ms: 10 });
    expect(meta["placement"]).toEqual({ mode: "smart" });
    expect(res.unverifiedErr).toMatch(/modern Worker version is unavailable and \/settings could not be verified/i);
  });

  it("checks approved connection authority fence on every live grant during unknown-outcome reconciliation (Pass 103 Finding 2)", async () => {
    const seedLegacyAdminUser = async (label: string) => {
      const id = env.USER_ACCOUNT.idFromName(`prod-${label}`);
      const stub = env.USER_ACCOUNT.get(id);
      await runInDurableObject(stub, (account, state) => {
        state.storage.kv.put("refreshToken", `refresh-${label}`);
        state.storage.kv.put("accessToken", { token: `oauth-${label}`, expires: Date.now() + 3_600_000 });
        state.storage.kv.put("grantedScopes", [
          "offline_access",
          "workers-scripts.metadata_read",
          "workers-scripts.edit",
          "workers-scripts.admin",
        ]);
        const doExports = state.exports as unknown as { TestConnectCallback(opts: { props: { label: string } }): unknown };
        state.storage.kv.put("callback", doExports.TestConnectCallback({ props: { label } }));
        void account;
      });
      return id.toString();
    };
    const legacyRecUserId = await seedLegacyAdminUser("p103-rec");
    const legacyClearUserId = await seedLegacyAdminUser("p103-clear");
    const hooks = env.TEST_HOOKS.getByName("pass103-reconcile-authority-fence");
    const res = await hooks.runPass103ReconcileAuthorityFenceScenario(legacyRecUserId, legacyClearUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.resA.applyErr).toMatch(/approved under a different connection authority/i);
    expect(res.resA.lockKept).toBe(true);
    expect(res.resB.applyErr).toMatch(/approved under a different connection authority/i);
    expect(res.resB.verifyCalls).toBe(1);
    expect(res.resB.lockKept).toBe(true);
  });

  it("requires exact _headers/_redirects names and text/plain MIME across validation, policy, approval card, and multipart upload (Pass 104 Finding 1)", async () => {
    const editorUserId = await seedOAuthUser("p104-assets", ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit"]);
    const hooks = env.TEST_HOOKS.getByName("pass104-asset-rule-modules");
    const res = await hooks.runPass104AssetRuleModulesScenario(editorUserId, { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME });
    // Nested assets/_headers must NOT claim to upload _headers rules and sends assets/_headers verbatim
    expect(res.nestedRes.autoApprovable).toBe(false);
    expect(res.nestedRes.actionKind).toBe("worker.version.upload_config");
    expect(res.nestedRes.cardJson).not.toMatch(/uploading:.*_headers|uploads static-asset rule module/i);
    expect(res.nestedRes.cardJson).toContain("existing _headers/_redirects modules are not preserved");
    expect(res.nestedMultipart?.filenames).toEqual(["assets/_headers", "index.js"]);
    expect(res.nestedMultipart?.contentTypes["assets/_headers"]).toBe("text/plain");
    // Exact _headers with wrong MIME must be rejected
    expect(res.badMimeErr).toMatch(/Static-asset rule module "_headers" must use content type "text\/plain"/i);
    // Exact _headers and _redirects with text/plain escalate, advertise rules on card, and send exact part names with text/plain
    expect(res.exactRes.autoApprovable).toBe(false);
    expect(res.exactRes.actionKind).toBe("worker.version.upload_config");
    expect(res.exactRes.cardJson).toContain("(uploading: _headers, _redirects)");
    expect(res.exactRes.cardJson).toContain("uploads static-asset rule module(s) (_headers, _redirects)");
    expect(res.exactMultipart?.filenames).toEqual(["_headers", "_redirects", "index.js"]);
    expect(res.exactMultipart?.contentTypes["_headers"]).toBe("text/plain");
    expect(res.exactMultipart?.contentTypes["_redirects"]).toBe("text/plain");
  });

  it("passes real observer check and preserves verified legacy resources.bindings on modern-version 404 fallback (Pass 105 Findings 1 & 2)", async () => {
    const editorUserId = await seedOAuthUser("p105-editor", ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit"]);
    const observerUserId = await seedOAuthUser("p105-observer", ["offline_access", "workers-scripts.metadata_read"]);
    const hooks = env.TEST_HOOKS.getByName("pass105-legacy-observer-bindings");
    const res = await hooks.runPass105LegacyFallbackObserverAndBindingsScenario(editorUserId, observerUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.subresources.some((s) => s.includes("/worker-version/"))).toBe(false);
    expect(res.subresources.some((s) => s.includes("/legacy-version-exact/"))).toBe(true);
    expect(res.getVersionSubresources.some((s) => s.includes("/worker-version/"))).toBe(false);
    expect(res.getVersionSubresources.some((s) => s.includes("/legacy-version-exact/"))).toBe(true);
    const meta = JSON.parse(res.uploadedMetaJson) as { keep_bindings?: string[]; keep_assets?: boolean };
    expect(meta.keep_bindings).toEqual(["secret_text", "secret_key", "plain_text", "json", "kv_namespace", "assets"]);
    expect(meta.keep_assets).toBe(true);
    expect(res.secretGuardErr).toMatch(/Workers Admin permission/i);
    expect(res.missingBindingsErr).toMatch(/binding inventory could not be verified/i);
    expect(res.badBindingRowErr).toMatch(/binding inventory could not be verified/i);
  });

  it("uses pinned legacy bindings when modern omits bindings and completes two-step legacy upload+deploy (Pass 106 Findings 1 & 2)", async () => {
    const editorUserId = await seedOAuthUser("p106-editor", ["offline_access", "workers-scripts.metadata_read", "workers-scripts.content_read", "workers-scripts.edit"]);
    const adminUserId = await seedOAuthUser("p106-admin", ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit", "workers-scripts.admin"]);
    const observerUserId = await seedOAuthUser("p106-observer", ["offline_access", "workers-scripts.metadata_read", "workers-scripts.content_read"]);
    const hooks = env.TEST_HOOKS.getByName("pass106-legacy-upload-deploy-and-omitted-bindings");
    const res = await hooks.runPass106LegacyUploadDeployAndModernOmittedBindingsScenario(editorUserId, adminUserId, observerUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.omitKeepErr).toBeNull();
    const keepMeta = JSON.parse(res.omitKeepMetaJson) as { keep_bindings?: string[]; keep_assets?: boolean };
    expect(keepMeta.keep_bindings).toEqual(["secret_text", "secret_key", "plain_text", "json", "kv_namespace", "assets"]);
    expect(keepMeta.keep_assets).toBe(true);
    expect(res.omitEditorSecretGuardErr).toMatch(/Workers Admin permission/i);
    expect(res.omitAdminClearErr).toBeNull();
    expect(res.omitNoLegErr).toMatch(/binding inventory could not be verified/i);
    expect(res.flowUploadAndDeployHandleErr).toBeNull();
    expect(res.postApplyHandleContent).toEqual({
      versionId: "00000002-0002-4000-8000-000000000002",
      moduleContent: 'export default { fetch() { return new Response("v2"); } };',
    });
    expect(res.postApplyOlderVersionErr).toMatch(/legacy raw script download only covers the latest version/i);
    expect(res.postApplyDriftErr).toMatch(/latest version changed while reading version/i);
    expect(res.flowDeployDirectUuidErr).toBeNull();
    expect(res.flowExternalVersionErr).toMatch(/Cannot verify Durable Object migrations.*version details unavailable/i);
    const deployBodies = JSON.parse(res.deployBodiesJson) as Array<{ versions: Array<{ version_id: string; percentage: number }> }>;
    expect(deployBodies).toHaveLength(2);
    expect(deployBodies[0]?.versions).toEqual([{ version_id: "00000002-0002-4000-8000-000000000002", percentage: 100 }]);
    expect(deployBodies[1]?.versions).toEqual([{ version_id: "00000002-0002-4000-8000-000000000002", percentage: 100 }]);
  });

  it("pins staging authority across reads/401/admin-escalation and omits bindings_inherit/keep_bindings on verified first upload (Pass 107 Findings 1 & 2)", async () => {
    const seedLegacyUser = async (label: string, scopes: string[]): Promise<string> => {
      const id = env.USER_ACCOUNT.idFromName(`prod-${label}`);
      await runInDurableObject(env.USER_ACCOUNT.get(id), (account, state) => {
        state.storage.kv.put("refreshToken", `refresh-${label}`);
        state.storage.kv.put("accessToken", { token: `oauth-${label}`, expires: Date.now() + 3_600_000 });
        state.storage.kv.put("grantedScopes", scopes);
        const doExports = state.exports as unknown as { TestConnectCallback(opts: { props: { label: string } }): unknown };
        state.storage.kv.put("callback", doExports.TestConnectCallback({ props: { label } }));
        void account;
      });
      return id.toString();
    };
    const editorScopes = ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit"];
    const adminScopes = [...editorScopes, "workers-scripts.admin"];
    const legacyStageUserId = await seedLegacyUser("p107-stage", editorScopes);
    const legacy401UserId = await seedLegacyUser("p107-401", editorScopes);
    const legacyAdminEscUserId = await seedLegacyUser("p107-admin", adminScopes);
    const firstUploadUserId = await seedOAuthUser("p107-first", editorScopes);
    const hooks = env.TEST_HOOKS.getByName("pass107-staging-authority-and-first-upload");
    const res = await hooks.runPass107StagingAuthorityAndFirstUploadBindingsScenario(
      legacyStageUserId,
      legacy401UserId,
      legacyAdminEscUserId,
      firstUploadUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
    );
    expect(res.stageRes.applyErr).toMatch(/approved under a connection that has since been replaced/i);
    expect(res.stageRes.postCalls).toBe(0);
    expect(res.res401.stageErr).toMatch(/connection authority changed while staging/i);
    expect(res.res401.queuedCount).toBe(0);
    expect(res.adminEscRes.stageErr).toMatch(/connection authority changed while staging/i);
    expect(res.adminEscRes.queuedCount).toBe(0);
    expect(res.firstRes.applyErr).toBeNull();
    expect(res.firstRes.firstQuery).toBeNull();
    const firstMeta = JSON.parse(res.firstRes.firstMetaJson) as Record<string, unknown>;
    expect("keep_bindings" in firstMeta).toBe(false);
  });

  it("authorizes modern versions list with its own worker-versions probe separate from version detail (Pass 108 Finding 1)", async () => {
    const seedWithToken = async (label: string, token: string, scopes: string[]): Promise<string> => {
      const id = env.USER_ACCOUNT.idFromName(`prod-${label}`);
      await runInDurableObject(env.USER_ACCOUNT.get(id), (account, state) => {
        state.storage.kv.put("refreshToken", `refresh-${label}`);
        state.storage.kv.put("accessToken", { token, expires: Date.now() + 3_600_000 });
        state.storage.kv.put("grantedScopes", scopes);
        state.storage.kv.put("identity", { id: `cf-user-${label}`, email: `${label}@example.com`, displayName: label });
        void account;
      });
      return id.toString();
    };
    const editorUserId = await seedWithToken("p108-editor", "oauth-p108-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const listOnlyUserId = await seedWithToken("p108-list-only", "oauth-p108-list-only", [
      "offline_access",
      "workers-scripts.metadata_read",
    ]);
    const listDeniedUserId = await seedWithToken("p108-list-denied", "oauth-p108-list-denied", [
      "offline_access",
      "workers-scripts.metadata_read",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass108-modern-versions-list-split");
    const res = await hooks.runPass108ModernVersionsListPermissionSplitScenario(
      editorUserId,
      listOnlyUserId,
      listDeniedUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
    );
    expect(res.listCount).toBe(1);
    expect(res.listSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker/${res.wId}`,
      `account/${ACCOUNT_ID}/worker-versions/${res.wId}`,
    ]);
    expect(res.listAllowed).toEqual(["list-only"]);
    expect(res.detailErr).toBeNull();
      expect(res.detailSubresources).toEqual([`account/${ACCOUNT_ID}/worker/${res.wId}/version/00000001-0001-4000-8000-000000000001`]);
    expect(res.detailAllowed).toEqual([]);
    expect(res.emptyListAllowed).toEqual(["list-only"]);
    expect(res.emptyDetailAllowed).toEqual([]);
    // Pass 116 Finding 1: first-upload staging authorizes the modern worker-versions read before exposing worker.resource.version.create_config.
    expect(res.emptyUploadSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker/${res.emptyWId}`,
      `account/${ACCOUNT_ID}/worker-versions/${res.emptyWId}`,
    ]);
    expect(res.emptyUploadAllowed).toEqual(["list-only"]);
    expect(res.emptyUploadDeniedErr).toMatch(/observer access denied/i);
    expect(res.emptyUploadDeniedQueuedCount).toBe(0);
    expect(res.emptyUploadAllowedActionKind).toBe("worker.resource.version.create_config");
  });

  it("supports create + upload + deploy with deployed_on: null when /deployments 404s and checks redacted settings fingerprint on deleteScript", async () => {
    const adminId = env.USER_ACCOUNT.idFromName("prod-rollout-settings-admin");
    await runInDurableObject(env.USER_ACCOUNT.get(adminId), (account, state) => {
      state.storage.kv.put("refreshToken", "refresh-rollout-settings-admin");
      state.storage.kv.put("accessToken", { token: "oauth-rollout-settings-admin", expires: Date.now() + 3_600_000 });
      state.storage.kv.put("grantedScopes", [
        "offline_access",
        "workers-scripts.metadata_read",
        "workers-scripts.edit",
        "workers-scripts.admin",
      ]);
      state.storage.kv.put("identity", { id: "cf-user-rollout-settings-admin", email: "rollout-settings-admin@example.com", displayName: "rollout-settings-admin" });
      void account;
    });
    const hooks = env.TEST_HOOKS.getByName("first-rollout-and-delete-settings");
    const res = await hooks.runFirstRolloutAndDeleteSettingsScenario(adminId.toString(), {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.stagedAfterUpload).toMatchObject({ deployStageErr: null, deployApplyErr: null, deployPosts: 1, deployStatus: "submitted", deployPostsBeforeApply: 0 });
    expect(res.chainedBeforeUpload).toMatchObject({ deployStageErr: null, deployApplyErr: null, deployPosts: 1, deployStatus: "submitted", deployPostsBeforeApply: 0 });
    expect(res.missingDeployedOn.deployStageErr).toMatch(/active deployment could not be verified/i);
    expect(res.missingDeployedOn.deployPosts).toBe(0);
    expect(res.nonNullDeployedOn.deployStageErr).toMatch(/active deployment could not be verified/i);
    expect(res.nonNullDeployedOn.deployPosts).toBe(0);
    expect(res.legacy404StagedAfterUpload).toMatchObject({
      deployStageErr: null,
      deployApplyErr: null,
      deployPosts: 1,
      deployStatus: "submitted",
      deployPostsBeforeApply: 0,
      listedDeployableIds: null,
      listedDeployableSubresources: [
        `account/${ACCOUNT_ID}/worker/${res.legacy404StagedAfterUpload.workerId}`,
        `account/${ACCOUNT_ID}/worker-versions/${res.legacy404StagedAfterUpload.workerId}`,
      ],
    });
    expect(res.legacy404StagedAfterUpload.listedDeployableErr).toMatch(/filtered version history \(deployable=true\) is unavailable; call listVersions\(\)/i);
    expect(res.legacy404StagedAfterUpload.postDeployListedDeployableErr).toMatch(/filtered version history \(deployable=true\) is unavailable; call listVersions\(\)/i);
    expect(res.legacy404StagedAfterUpload.postDeployListedDeployableIds).toBeNull();
    expect(res.legacy404ChainedBeforeUpload).toMatchObject({ deployStageErr: null, deployApplyErr: null, deployPosts: 1, deployStatus: "submitted", deployPostsBeforeApply: 0 });
    expect(res.legacy404ForeignVersion.deployStageErr).toMatch(/not found in the uploaded versions for Worker/i);
    expect(res.legacy404ForeignVersion.deployPosts).toBe(0);
    expect(res.legacy404MultiVersion).toMatchObject({
      deployStageErr: null,
      deployApplyErr: null,
      deployPosts: 1,
      deployStatus: "submitted",
      deployPostsBeforeApply: 0,
      listedDeployableIds: null,
      postDeployListedDeployableIds: null,
      secondDeployApplyErr: null,
      rollbackApplyErr: null,
    });
    expect(res.legacy404MultiVersion.listedDeployableErr).toMatch(/filtered version history \(deployable=true\) is unavailable; call listVersions\(\)/i);
    expect(res.legacy404MultiVersion.postDeployListedDeployableErr).toMatch(/filtered version history \(deployable=true\) is unavailable; call listVersions\(\)/i);
    expect(res.legacy404MultiVersion.secondDeployStageErr).toMatch(/deployable version history \(deployable=true\) is unavailable; cannot verify deployment eligibility/i);
    expect(res.legacy404MultiVersion.secondDeploySubresources).toEqual([`account/${ACCOUNT_ID}/worker/${res.legacy404MultiVersion.workerId}`]);
    expect(res.legacy404MultiVersion.rollbackStageErr).toMatch(/deployable version history \(deployable=true\) is unavailable; cannot verify rollback eligibility/i);
    expect(res.legacy404MultiVersion.rollbackSubresources).toEqual([`account/${ACCOUNT_ID}/worker/${res.legacy404MultiVersion.workerId}`]);
    expect(res.legacy404UnverifiedDeployment.listedDeployableErr).toMatch(/filtered version history \(deployable=true\) is unavailable/i);
    expect(res.legacy404UnverifiedDeployment.deployStageErr).toMatch(/active deployment could not be verified/i);
    expect(res.legacy404UnverifiedDeployment.deployPosts).toBe(0);
    expect(res.routingReceipts).toEqual({ subStatus: "submitted", rbStatus: "submitted", writesBeforeApply: 0 });
    expect(res.delDriftRes.applyErr).toMatch(/settings changed after approval/i);
    expect(res.delDriftRes.driftDeletes).toBe(0);
    expect(res.del404StageErr).toMatch(/settings could not be verified/i);
    expect(res.delZeroRes).toEqual({ applyErr: null, zeroDeletes: 1 });
  });

  it("prunes reconciled staged submissions, paginates consistently after upload resolution, and canonicalizes latest version UUIDs", async () => {
    const userId = await seedOAuthUser("reconcile-pagination-user", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("reconcile-pagination-regressions");
    const res = await hooks.runReconcilePaginationAndVersionBaselineScenario(userId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.f1a).toMatchObject({ cyclesCompleted: 52, cycleErr: null, postStageErr: null, allocsLeft: 0 });
    expect(res.f1a.lateApplyErr).toMatch(/Cleared unconfirmed staged submission/i);
    expect(res.f1b.lateDepApplyErr).toMatch(/depended on provisional upload/i);
    expect(res.f1b.nextStageErr).toBeNull();
    expect(res.f2.p1Mid).toEqual([res.f2.v3]);
    expect(res.f2.p2After).toEqual([res.f2.v2]);
    expect(res.f2.boundP1).toEqual([res.f2.v3]);
    expect(res.f2.boundP2).toEqual([res.f2.v2]);
    expect(res.f2.boundP3).toEqual([res.f2.v1]);
    expect(res.f3Bad.stageErr).toMatch(/latest version could not be verified/i);
    expect(res.f3Bad.applyErr).toBeNull();
    expect(res.f3Bad.badPosts).toBe(0);
    expect(res.f3Case).toEqual({ stageErr: null, applyErr: null, casePosts: 1 });
    expect(res.f4StageDisagree.stageErr).toMatch(/latest version could not be verified/i);
    expect(res.f4StageDisagree.queued).toBe(0);
    expect(res.f4StageDisagree.posts).toBe(0);
    expect(res.f4ApplyDisagree.stageErr).toBeNull();
    expect(res.f4ApplyDisagree.applyErr).toMatch(/latest version could not be verified/i);
    expect(res.f4ApplyDisagree.posts).toBe(0);
    expect(res.f5OmittedItems.stageErr).toBeNull();
    expect(res.f5OmittedItems.applyErr).toBeNull();
    expect(res.f5OmittedItems.pendingCount).toBe(1);
    expect(res.f5OmittedItems.afterIds).toEqual([res.f2.v2]);
    expect(res.f5OmittedItems.modernHits).toBeGreaterThanOrEqual(2);
    expect(res.f5ExplicitEmpty).toEqual({ idsOut: [], modernHits: 0 });
  });

  it("enforces creation authority across 401 retries, authorizes displaced rollback-window versions, and surfaces rollback messages", async () => {
    const legacyAdminId = env.USER_ACCOUNT.idFromName("prod-create-auth-swap-admin");
    await runInDurableObject(env.USER_ACCOUNT.get(legacyAdminId), (account, state) => {
      state.storage.kv.put("refreshToken", "refresh-create-auth-swap-admin");
      state.storage.kv.put("accessToken", { token: "oauth-create-auth-swap-admin", expires: Date.now() + 3_600_000 });
      state.storage.kv.put("grantedScopes", [
        "offline_access",
        "workers-scripts.metadata_read",
        "workers-scripts.edit",
        "workers-scripts.admin",
      ]);
      const doExports = state.exports as unknown as { TestConnectCallback(opts: { props: { label: string } }): unknown };
      state.storage.kv.put("callback", doExports.TestConnectCallback({ props: { label: "create-auth-swap-admin" } }));
      void account;
    });
    const legacyAdminUserId = legacyAdminId.toString();
    const editorUserId = await seedOAuthUser("rb-disclosure-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const observerAllowUserId = await seedOAuthUser("rb-disclosure-observer-allow", [
      "offline_access",
      "workers-scripts.metadata_read",
    ]);
    const observerDenyUserId = await seedOAuthUser("rb-disclosure-observer-deny", [
      "offline_access",
      "workers-scripts.metadata_read",
    ]);
    const hooks = env.TEST_HOOKS.getByName("creation-auth-rollback-disclosure");
    const res = await hooks.runCreationAuthorityAndRollbackDisclosureScenario(
      legacyAdminUserId,
      editorUserId,
      observerAllowUserId,
      observerDenyUserId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
    );

    // 1. applyCreation rejects a 401 retry that resolves a different Workers Admin authority without re-POSTing
    expect(res.createAuthSwapErr).toMatch(/connection authority changed while retrying Worker creation/i);
    expect(res.createPostCalls).toBe(1);

    // 2. Full rollback window discloses displaced version UUID and enforces observer access to its legacy-version subresource
    expect(res.rbStageErr).toBeNull();
    expect(JSON.parse(res.rbFieldsJson)).toContainEqual({
      kind: "inline",
      label: "Rollback window",
      value: `100-version rollback window is full; uploading will displace deployable version ${res.oldestId}.`,
    });
    expect(res.stagingSubresources).toContain(res.expectedDisplacedSubresource);
    expect(res.observerAllowed).toEqual(["obs-allow"]);
    expect(res.observerDenied).toEqual([]);

    // 3. rollbackDeployment card renders typed Message field when non-empty, omits blank messages, and forwards workers/message annotation
    expect(res.rollbackMsgResult.withMsgComplete).toBe(true);
    expect(JSON.parse(res.rollbackMsgResult.withMsgFieldsJson)).toContainEqual({
      kind: "inline",
      label: "Message",
      value: "Revert canary after 5xx spike",
    });
    expect(
      (JSON.parse(res.rollbackMsgResult.blankMsgFieldsJson) as Array<{ label: string }>).some((f) => f.label === "Message"),
    ).toBe(false);
    expect(JSON.parse(res.rollbackMsgResult.postedDeploymentBodiesJson)).toEqual([
      {
        strategy: "percentage",
        versions: [{ version_id: "11111111-1111-4111-8111-111111111111", percentage: 100 }],
        annotations: { "workers/message": "Revert canary after 5xx spike" },
      },
      {
        strategy: "percentage",
        versions: [{ version_id: "11111111-1111-4111-8111-111111111111", percentage: 100 }],
      },
    ]);
  });

  it("backs off modern first-rollout version page size on 1 MiB limit and discloses version deletion on deleteScript card", async () => {
    const adminUserId = await seedOAuthUser("backoff-delete-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("first-rollout-backoff-delete-card");
    const res = await hooks.runFirstRolloutBackoffAndDeleteCardScenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // 1a-0. Ordinary listVersions backs off on body_too_large (20 -> 10 -> 5) and never-deployed deleteScript with /settings 404 succeeds
    expect(res.heavyResult.ordinaryPage1Ids).toEqual(res.heavyResult.expectedIds);
    expect(JSON.parse(res.heavyResult.ordinaryPage1RequestsJson)).toEqual([
      { page: 1, perPage: 20 }, { page: 1, perPage: 10 },
      { page: 1, perPage: 5 }, { page: 2, perPage: 5 }, { page: 3, perPage: 5 },
    ]);
    expect(res.heavyResult.ordinaryPage2Ids).toEqual(res.heavyResult.expectedIds.slice(6, 12));
    expect(JSON.parse(res.heavyResult.ordinaryPage2RequestsJson)).toEqual([{ page: 2, perPage: 6 }, { page: 1, perPage: 6 }]);
    expect(res.heavyResult.preDeployDeleteStatus).toBe("submitted");
    expect(res.heavyResult.preDeployDeleted).toBe(true);

    // 1a. Heavy first-rollout versions: listVersions(deployable=true) fails closed, while first-rollout deployVersion backs off 100 -> 50 -> 25 -> 12 -> 6 across pages 1..3
    expect(res.heavyResult.listDeployableErr).toMatch(/filtered version history \(deployable=true\) is unavailable; call listVersions\(\)/i);
    expect(res.heavyResult.deployStatus).toBe("submitted");
    expect(res.heavyResult.heavyDeployPosts).toBe(1);
    expect(JSON.parse(res.heavyResult.deployRequestsJson)).toEqual([
      { page: 1, perPage: 100 },
      { page: 1, perPage: 50 },
      { page: 1, perPage: 25 },
      { page: 1, perPage: 12 },
      { page: 1, perPage: 6 },
      { page: 2, perPage: 6 },
      { page: 3, perPage: 6 },
    ]);

    // 1b. Server-clamped per_page (100 -> 6 on page 1) + mid-walk page-2 body_too_large -> halves capped page size to per_page=3 and restarts from page 1
    expect(res.clampedResult.deployStatus).toBe("submitted");
    expect(JSON.parse(res.clampedResult.clampedRequestsJson)).toEqual([
      { page: 1, perPage: 100 },
      { page: 2, perPage: 100 },
      { page: 1, perPage: 3 },
      { page: 2, perPage: 3 },
      { page: 3, perPage: 3 },
      { page: 4, perPage: 3 },
    ]);

    // 1c. Server caps page size AND omits result_info completely + mid-walk body_too_large -> halves capped page size to per_page=2, restarts from page 1, and deploys later-page version
    expect(res.omittedResult.deployStatus).toBe("submitted");
    expect(res.omittedResult.omittedDeployPosts).toBe(1);
    expect(JSON.parse(res.omittedResult.deployRequestsJson)).toEqual([
      { page: 1, perPage: 100 },
      { page: 2, perPage: 100 },
      { page: 1, perPage: 2 },
      { page: 2, perPage: 2 },
      { page: 3, perPage: 2 },
      { page: 4, perPage: 2 },
      { page: 5, perPage: 2 },
      { page: 6, perPage: 2 },
    ]);

    // 1d. Provider caps per_page at 3 while caller requests perPage=10 across pages 1..3: zero skipped entries
    expect(res.cappedListResult.p1Ids).toEqual(res.cappedListResult.expectedIds.slice(0, 10));
    expect(res.cappedListResult.p2Ids).toEqual(res.cappedListResult.expectedIds.slice(10, 20));
    expect(res.cappedListResult.p3Ids).toEqual(res.cappedListResult.expectedIds.slice(20, 22));

    // 1e. Short upstream page 1 followed by full pages ([8, 20, 20], per_page: 20, total_pages: 3, total_count: 48):
    // universal logical slicing returns consistent non-overlapping slices (0..20, 20..40, 40..48) with zero duplicates/skips
    expect(res.shortFirstListResult.p1Ids).toEqual(res.shortFirstListResult.expectedIds.slice(0, 20));
    expect(res.shortFirstListResult.p2Ids).toEqual(res.shortFirstListResult.expectedIds.slice(20, 40));
    expect(res.shortFirstListResult.p3Ids).toEqual(res.shortFirstListResult.expectedIds.slice(40, 48));
    expect([...res.shortFirstListResult.p1Ids, ...res.shortFirstListResult.p2Ids, ...res.shortFirstListResult.p3Ids]).toEqual(res.shortFirstListResult.expectedIds);

    // 1f. Short non-final pages in collectVersionsWindow ([2, 2, 2], per_page: 5, total_pages: 3, total_count: 6)
    expect(res.shortWindowResult.listedIds).toEqual(res.shortWindowResult.expectedIds);
    expect(res.shortWindowResult.deployStatus).toBe("submitted");
    expect(res.shortWindowResult.shortWindowDeployPosts).toBe(1);

    // 2. deleteScript approval card discloses permanent deletion of versions and deployments with no rollback history
    expect(res.heavyResult.deleteDesc).toMatch(/all of its versions and deployments/i);
    expect(res.heavyResult.deleteDesc).toMatch(/no version history to roll back to/i);
  });

  it("verifies active deployment before enabling workers.dev routing and rejects ineligible Worker names before queuing", async () => {
    const adminUserId = await seedOAuthUser("subdomain-guard-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("subdomain-deployment-name-guard");
    const res = await hooks.runSetSubdomainDeploymentAndNameGuardScenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // 1. Active deployment must be verifiable at staging and unchanged at apply when enabling workers.dev routing
    expect(res.driftResult.unverifiedErr).toMatch(/active deployment could not be verified/i);
    expect(res.driftResult.unverifiedQueued).toBe(0);
    expect(res.driftResult.driftApplyErr).toMatch(/active deployment changed after approval/i);
    // 2 POSTs total: 1 for stable re-staged enablement + 1 for disablement (0 for drifted enablement)
    expect(res.driftResult.driftSubdomainPosts).toBe(2);

    // 2. Ineligible workers.dev names (e.g. underscore) are rejected before queuing enablement, while disablement succeeds
    expect(res.nameResult.enableErr).toMatch(/cannot serve on workers\.dev/i);
    expect(res.nameResult.enableQueued).toBe(0);
    expect(res.nameResult.disableQueued).toBe(1);
    expect(res.nameResult.underscoreSubdomainPosts).toBe(1);
  });

  it("verifies active-version bindings from scripts version on getSettings 404 and gates explicit assets bindings on confirmed inheritable assets", async () => {
    const adminUserId = await seedOAuthUser("pr7-review4-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pr7-review4-settings-assets");
    const res = await hooks.runPr7Review4SettingsAndAssetsScenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Finding 2a: modern active version omits bindings -> scripts version supplies bindings and is authorized in observation subresources
    expect(JSON.parse(res.scriptVersionBindingsJson)).toEqual([{ name: "SCRIPT_KV", type: "kv_namespace" }]);
    expect(res.scriptVersionSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker/93939393-9393-4939-8939-939393939301`,
      `account/${ACCOUNT_ID}/worker-versions/93939393-9393-4939-8939-939393939301`,
      `account/${ACCOUNT_ID}/worker/93939393-9393-4939-8939-939393939301/version/91919191-9191-4919-8919-919191919101`,
      `account/${ACCOUNT_ID}/worker/93939393-9393-4939-8939-939393939301/legacy-version-exact/91919191-9191-4919-8919-919191919101`,
    ]);

    // Finding 2b: modern active version includes verified bindings -> no scripts version read or secondary subresource
    expect(JSON.parse(res.modernBindingsJson)).toEqual([{ name: "MOD_KV", type: "kv_namespace" }]);
    expect(res.modernScriptVersionCalls).toBe(0);
    expect(res.modernSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker/93939393-9393-4939-8939-939393939302`,
      `account/${ACCOUNT_ID}/worker-versions/93939393-9393-4939-8939-939393939302`,
      `account/${ACCOUNT_ID}/worker/93939393-9393-4939-8939-939393939302/version/91919191-9191-4919-8919-919191919101`,
    ]);

    // Finding 2c: modern omits bindings and scripts version is unavailable -> throws instead of silently returning []
    expect(res.unavailableBindingsErr).toMatch(/omitted bindings and.*bindings could not be verified/i);

    // Finding 3a: unknown asset inventory rejects attaching explicit assets binding while code-only upload still preserves keep_assets: true
    expect(res.unknownAttachErr).toMatch(/no static asset bundle to inherit/i);
    expect(res.unknownAttachQueued).toBe(0);
    expect(res.unknownCodeOnlyKeepAssets).toBe(true);

    // Finding 3c: only an explicit flag on the sole deployment lets a code-only upload skip keep_assets
    expect(res.assetProof).toEqual({
      absent: { keepAssets: null, autoApprovable: true },
      unbound: { keepAssets: true, autoApprovable: false },
      split: { keepAssets: true, autoApprovable: false },
      unlisted: { keepAssets: true, autoApprovable: false },
      rollback: { keepAssets: true, autoApprovable: false },
    });

    // Finding 3b: stale /settings from older deployed version with assets does not authorize attaching explicit assets binding to newer asset-less version
    expect(res.staleSettingsAttachErr).toMatch(/no static asset bundle to inherit/i);
    expect(res.staleSettingsAttachQueued).toBe(0);
  });

  it("filters displaced rollback versions across mixed inventories and retries getScriptContent without sourcemaps on oversized responses", async () => {
    const userId = await seedOAuthUser("rollback-sm-fallback-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("rollback-displacement-sourcemap-fallback");
    const res = await hooks.runRollbackDisplacementAndSourcemapFallbackScenario(userId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // 1a. Mixed inventory (1 newer ineligible + 99 deployable): pending upload displaces v1 in both listVersions and deployVersion
    expect(res.mixedNewer.deployableIds).toHaveLength(99);
    expect(res.mixedNewer.deployableIds).not.toContain(res.mixedNewer.displacedId);
    expect(res.mixedNewer.deployableIds).toContain(res.mixedNewer.retainedId);
    expect(res.mixedNewer.displacedErr).toMatch(/not in the deployable versions list/i);
    expect(res.mixedNewer.retainedStatus).toBe("submitted");

    // 1b. Mixed inventory (99 deployable + 1 older ineligible): pending upload evicts the older ineligible slot, retaining v2
    expect(res.mixedOlder.deployableLen).toBe(100);
    expect(res.mixedOlder.includesRetained).toBe(true);
    expect(res.mixedOlder.retainedStatus).toBe("submitted");

    // 1c. Modern-only first-rollout fallback reserves the 100th slot for pending uploads
    expect(res.modernFirstRollout.displacedErr).toMatch(/not found in the uploaded versions for Worker/i);
    expect(res.modernFirstRollout.retainedStatus).toBe("submitted");

    // 2. getScriptContent retries with include=modules on body_too_large for explicit versionId and latest, and omits sourcemapsOmitted when false
    expect(res.sourcemapsFallback.explicitIncludes).toEqual(["modules,sourcemaps", "modules", "modules,sourcemaps"]);
    expect(res.sourcemapsFallback.latestIncludes).toEqual(["modules,sourcemaps", "modules"]);
    expect(res.sourcemapsFallback.explicitOmitted).toBe(true);
    expect(res.sourcemapsFallback.explicitModuleContent).toContain("new Response('ok')");
    expect(res.sourcemapsFallback.latestOmitted).toBe(true);
    expect(res.sourcemapsFallback.latestModuleContent).toContain("new Response('ok')");
    expect(res.sourcemapsFallback.normalHasOmittedKey).toBe(false);

    // 2b. Map-first (~2 MiB .map before 100 KB index.js) succeeds HTTP 200 but crowds out index.js -> retries with include=modules
    expect(res.sourcemapsFallback.crowdedIncludes).toEqual(["modules,sourcemaps", "modules"]);
    expect(res.sourcemapsFallback.crowdedOmitted).toBe(true);
    expect(res.sourcemapsFallback.crowdedModuleNames).toEqual(["index.js"]);
    expect(res.sourcemapsFallback.crowdedJsContentOmitted).toBeUndefined();
    expect(res.sourcemapsFallback.crowdedJsContentLen).toBeGreaterThan(100 * 1024);
    expect(res.sourcemapsFallback.crowdedJsContentHead).toContain("new Response('crowded-ok')");

    // 2c. Small source map + single >2 MiB JS file does NOT pointlessly drop the map
    expect(res.sourcemapsFallback.oversizedJsIncludes).toEqual(["modules,sourcemaps"]);
    expect(res.sourcemapsFallback.oversizedJsHasOmittedKey).toBe(false);
    expect(res.sourcemapsFallback.oversizedJsMapLen).toBe(16 * 1024);
    expect(res.sourcemapsFallback.oversizedJsSourceOmitted).toBe(true);
  });

  it("scopes uploadVersion observer authorization to data actually disclosed at submission (Pass 127 Finding 1)", async () => {
    const editorUserId = await seedOAuthUser("p127-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("pass127-upload-observer-scoping");
    const res = await hooks.runUploadVersionObserverScopingScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Non-displacing code-only upload authorizes all live source subresources before exposing a settings-dependent approval verdict
    expect(res.nonDispUploadDenyWorkerErr).toMatch(new RegExp(`Observer denied:.*worker/${res.nonDispId}`));
    expect(res.nonDispUploadDenyWorkerActions).toBe(0);
    expect(res.nonDispUploadDenyModernErr).toMatch(new RegExp(`Observer denied:.*version/${res.nonDispV1}`));
    expect(res.nonDispUploadDenyModernActions).toBe(0);
    expect(res.nonDispUploadDenyLegacyErr).toMatch(/Observer denied:.*\/legacy-version-exact\//);
    expect(res.nonDispUploadDenyLegacyActions).toBe(0);
    expect(res.nonDispStageSubresources).toEqual([
      [
        `account/${ACCOUNT_ID}/worker/${res.nonDispId}`,
        `account/${ACCOUNT_ID}/worker/${res.nonDispId}/version/${res.nonDispV1}`,
        `account/${ACCOUNT_ID}/worker/${res.nonDispId}/legacy-version-exact/${res.nonDispV1}`,
      ],
    ]);
    expect(res.nonDispGetVersionDeniedErr).toMatch(/Observer denied:.*\/legacy-version-exact\//);
    expect(res.nonDispGetVersionSubresources).toEqual([
      [
        `account/${ACCOUNT_ID}/worker/${res.nonDispId}`,
        `account/${ACCOUNT_ID}/worker/${res.nonDispId}/version/${res.nonDispV1}`,
        `account/${ACCOUNT_ID}/worker/${res.nonDispId}/legacy-version-exact/${res.nonDispV1}`,
      ],
    ]);

    // Displacing upload authorizes live source subresources plus the displaced legacy version UUID shown on the card
    expect(res.dispDeniedErr).toMatch(/Observer denied:.*\/legacy-version-exact\//);
    expect(res.dispStageSubresources).toEqual([
      [
        `account/${ACCOUNT_ID}/worker/${res.dispId}`,
        `account/${ACCOUNT_ID}/worker/${res.dispId}/version/${res.dispV1}`,
        `account/${ACCOUNT_ID}/worker/${res.dispId}/legacy-version-exact/${res.dispV1}`,
        `account/${ACCOUNT_ID}/worker/${res.dispId}/legacy-version-exact/${res.dispOldest}`,
      ],
    ]);

    // Displacing upload that also carries version-derived static assets authorizes BOTH source version AND displaced version subresources
    expect(res.dispAssetsDenySourceErr).toMatch(new RegExp(`Observer denied:.*legacy-version-exact/${res.dispAssetsV1}`));
    expect(res.dispAssetsDenyDisplacedErr).toMatch(new RegExp(`Observer denied:.*legacy-version-exact/${res.dispAssetsOldest}`));
    expect(res.dispAssetsStageSubresources).toEqual([
      [
        `account/${ACCOUNT_ID}/worker/${res.dispAssetsId}`,
        `account/${ACCOUNT_ID}/worker/${res.dispAssetsId}/version/${res.dispAssetsV1}`,
        `account/${ACCOUNT_ID}/worker/${res.dispAssetsId}/legacy-version-exact/${res.dispAssetsV1}`,
        `account/${ACCOUNT_ID}/worker/${res.dispAssetsId}/legacy-version-exact/${res.dispAssetsOldest}`,
      ],
    ]);
  });

  it("preserves local delete recovery while dispatch lease is active and reconciles after expiry (Pass 128 Finding 1)", async () => {
    const adminUserId = await seedOAuthUser("p128-admin", ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit", "workers-scripts.admin"]);
    const hooks = env.TEST_HOOKS.getByName("pass128-delete-recovery-active-lease");
    const res = await hooks.runDeleteRecoveryActiveLeaseScenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.activeLeaseErr).toMatch(/still has an active mutation lease/i);
    expect(res.recoveryPreservedWhileActive).toBe(true);
    expect(res.retryAfterExpiryErr).toBeNull();
    expect(res.fenceAfterReconcile).toBeNull();
    expect(res.recoveryClearedAfterReconcile).toBe(true);
  });

  it("paginates legacy deployable version windows and keeps modern fallback (Pass 129 Finding 1)", async () => {
    const editorUserId = await seedOAuthUser("p129-editor", ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit"]);
    const hooks = env.TEST_HOOKS.getByName("pass129-deployable-list-paginated");
    const res = await hooks.runDeployableListPaginatedScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.capRes.beforeLen).toBe(100);
    expect(res.capRes.beforeLast).toBe(res.capRes.oldestId);
    expect(res.capRes.capQueriesCount).toBeGreaterThanOrEqual(5);
    expect(res.capRes.duringLen).toBe(100);
    expect(res.capRes.duringFirst).toBe(res.capRes.provisionalId);
    expect(res.capRes.duringLast).toBe(res.capRes.secondOldestId);
    expect(res.capRes.duringHasDisplaced).toBe(false);

    expect(res.bigRes.len).toBe(100);
    expect(res.bigRes.last).toBe(res.capRes.oldestId);
    expect(res.bigRes.perPages).toEqual([100, 50, 50]);

    expect(res.modRes.listErr).toMatch(/filtered version history \(deployable=true\) is unavailable; call listVersions\(\)/i);
    expect(res.modRes.deployStatus).toBe("submitted");
  });

  it("accepts unpaginated deployable=true responses (< 100 versions without result_info) for listVersions, deployVersion, and rollbackDeployment", async () => {
    const adminUserId = await seedOAuthUser("unpaginated-deployable-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("unpaginated-deployable-versions");
    const res = await hooks.runUnpaginatedDeployableVersionsScenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    for (const [entry, expectedLen] of [
      [res.two, 2],
      [res.ninetyNine, 99],
    ] as const) {
      expect(entry.listedLen).toBe(expectedLen);
      expect(entry.tinySplitErr).toMatch(/0 or a finite number between 0\.01 and 100/);
      expect(entry.queuedAfterTinySplit).toBe(0);
      expect(entry.deployStatus).toBe("submitted");
      expect(entry.deployApplyErr).toBeNull();
      expect(entry.rollbackStatus).toBe("submitted");
      expect(entry.rollbackApplyErr).toBeNull();
      expect(entry.deploymentPosts).toBe(2);
      expect(entry.deployablePages.length).toBeGreaterThan(0);
      expect(entry.deployablePages.every((p: number) => p === 1)).toBe(true);
    }
  });

  it("blocks upload auto-approval after mid-walk page-size backoff and fails closed on contradictory empty version pages", async () => {
    const adminUserId = await seedOAuthUser("backoff-contradictory-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("backoff-and-contradictory-empty");
    const res = await hooks.runBackoffUploadAndContradictoryEmptyScenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.backoffRes.versionId).toMatch(/^prov:ver:/);
    expect(res.backoffRes.queuedCount).toBe(1);
    expect(res.backoffRes.autoApproved).toBe(false);
    expect(res.contradictoryRes.uploadErr).toMatch(/latest version could not be verified|cannot verify/i);
    expect(res.contradictoryRes.contentErr).toMatch(/version history could not be read/i);
    expect(res.contradictoryRes.listErr).toMatch(/version history is unavailable/i);
    expect(res.contradictoryRes.queuedCount).toBe(0);
  });

  it("refuses zero-version setSubdomain before queuing when legacy /subdomain returns confirmed 404 and preserves access level in describe().url across reattach", async () => {
    const adminUserId = await seedOAuthUser("zero-sub-and-describe-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("zero-sub-and-describe");
    const res = await hooks.runZeroVersionSubdomainAndDescribeReattachScenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    expect(res.missingRoute.err).toMatch(/no uploaded script version yet/i);
    expect(res.missingRoute.queuedCount).toBe(0);
    expect(res.missingRoute.postCount).toBe(0);

    expect(res.availableRoute.status).toBe("submitted");
    expect(res.availableRoute.queuedCount).toBe(1);

    expect(res.transientRoute.err).toBeTruthy();
    expect(res.transientRoute.err).not.toMatch(/no uploaded script version yet/i);
    expect(res.transientRoute.queuedCount).toBe(0);
    expect(res.transientRoute.postCount).toBe(0);

    const baseUrl = `https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/${SCRIPT_NAME}`;
    expect(res.reattach.read).toEqual({
      initialUrl: baseUrl,
      initialTsType: "CloudflareWorkerScriptSession",
      reattachedUrl: baseUrl,
      reattachedTsType: "CloudflareWorkerScriptSession",
    });
    expect(res.reattach.edit).toEqual({
      initialUrl: `${baseUrl}?access=edit`,
      initialTsType: "CloudflareWorkerScriptEditorSession",
      reattachedUrl: `${baseUrl}?access=edit`,
      reattachedTsType: "CloudflareWorkerScriptEditorSession",
    });
    expect(res.reattach.admin).toEqual({
      initialUrl: `${baseUrl}?access=admin`,
      initialTsType: "CloudflareWorkerScriptAdminSession",
      reattachedUrl: `${baseUrl}?access=admin`,
      reattachedTsType: "CloudflareWorkerScriptAdminSession",
    });
  });

  it("authorizes modern/legacy version proof in raw-script fallback and skips /secrets for binding-preserving and first uploads", async () => {
    const seedWithToken = async (label: string, token: string, scopes: string[]): Promise<string> => {
      const id = env.USER_ACCOUNT.idFromName(`prod-${label}`);
      await runInDurableObject(env.USER_ACCOUNT.get(id), (account, state) => {
        state.storage.kv.put("refreshToken", `refresh-${label}`);
        state.storage.kv.put("accessToken", { token, expires: Date.now() + 3_600_000 });
        state.storage.kv.put("grantedScopes", scopes);
        state.storage.kv.put("identity", { id: `cf-user-${label}`, email: `${label}@example.com`, displayName: label });
        void account;
      });
      return id.toString();
    };
    const editorUserId = await seedWithToken("r26-editor", "oauth-r26-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
      "workers-scripts.edit",
    ]);
    const modernDeniedObserverId = await seedWithToken("r26-modern-denied", "oauth-r26-modern-denied", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
    ]);
    const fullObserverId = await seedWithToken("r26-full-obs", "oauth-r26-full-obs", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
    ]);

    const hooks = env.TEST_HOOKS.getByName("round26-raw-script-auth-and-secrets-gating");
    const res = await hooks.runRound26RawScriptAuthAndSecretsGatingScenario(
      editorUserId,
      modernDeniedObserverId,
      fullObserverId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
    );

    expect(res.modernDeniedErr).toMatch(/observer access denied/i);
    expect(res.modernAllowedVersionId).toBe(res.v1);
    expect(res.modernRawSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker-legacy-content/${res.rawWId}`,
      `account/${ACCOUNT_ID}/worker/${res.rawWId}/legacy-version-exact/${res.v1}`,
      `account/${ACCOUNT_ID}/worker/${res.rawWId}/version/${res.v1}`,
    ]);

    expect(res.legacyAllowedVersionId).toBe(res.v1);
    expect(res.legacyRawSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker-legacy-content/${res.legacyWId}`,
      `account/${ACCOUNT_ID}/worker/${res.legacyWId}/legacy-version-exact/${res.v1}`,
      `account/${ACCOUNT_ID}/worker/${res.legacyWId}`,
    ]);

    expect(res.preserveVersionId).toMatch(/^prov:ver:/);
    expect(res.preserveCallsAfterCodeOnly).toBe(0);
    expect(res.modifyErr).toMatch(/503|Secrets inventory temporarily unavailable/i);
    expect(res.preserveCallsAfterModify).toBeGreaterThan(0);
    expect(res.firstVersionId).toMatch(/^prov:ver:/);
    expect(res.firstSecretsCalls).toBe(0);
  });

  it("omits active version UUID from pre-authorization getSettings fallback errors", async () => {
    const seedWithToken = async (label: string, token: string, scopes: string[]): Promise<string> => {
      const id = env.USER_ACCOUNT.idFromName(`prod-${label}`);
      await runInDurableObject(env.USER_ACCOUNT.get(id), (account, state) => {
        state.storage.kv.put("refreshToken", `refresh-${label}`);
        state.storage.kv.put("accessToken", { token, expires: Date.now() + 3_600_000 });
        state.storage.kv.put("grantedScopes", scopes);
        state.storage.kv.put("identity", { id: `cf-user-${label}`, email: `${label}@example.com`, displayName: label });
        void account;
      });
      return id.toString();
    };
    const readScopes = ["offline_access", "workers-scripts.metadata_read", "workers-scripts.content_read"];
    const editorUserId = await seedWithToken("gs-editor", "oauth-gs-editor", readScopes);
    const deniedObserverId = await seedWithToken("gs-denied", "oauth-gs-denied", readScopes);
    const workerDeniedObserverId = await seedWithToken("gs-worker-denied", "oauth-gs-worker-denied", readScopes);
    const allowedObserverId = await seedWithToken("gs-allowed", "oauth-gs-allowed", readScopes);

    const hooks = env.TEST_HOOKS.getByName("get-settings-fallback-error-redaction");
    const res = await hooks.runGetSettingsFallbackErrorRedactionScenario(editorUserId, deniedObserverId, workerDeniedObserverId, allowedObserverId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    expect(res.missingWorkerDeniedErr).toMatch(/observer access denied/i);
    expect(res.missingDetailErr).toMatch(/settings were unavailable for the active deployment version/i);
    expect(res.missingDetailErr).not.toContain(res.activeVersionId);
    expect(res.missingDetailErr).not.toContain(res.activeVersionId.slice(0, 8));
    expect(res.missingDetailObsCount).toBe(1);

    expect(res.omittedWorkerDeniedErr).toMatch(/observer access denied/i);
    expect(res.omittedBindingsDeniedErr).toMatch(/observer access denied/i);
    expect(res.omittedBindingsDeniedObsCount).toBe(0);
    expect(res.omittedBindingsAllowedErr).toMatch(/active deployment version omitted bindings and legacy version bindings could not be verified/i);
    expect(res.omittedBindingsAllowedErr).not.toContain(res.activeVersionId);
    expect(res.omittedBindingsAllowedErr).not.toContain(res.activeVersionId.slice(0, 8));
    expect(res.omittedBindingsAllowedObsCount).toBe(1);

    expect(res.undeployedDeniedErr).toMatch(/observer access denied/i);
    expect(res.undeployedAllowedErr).toMatch(/has uploaded versions, but no active deployment/i);
    expect(res.undeployedAllowedObsCount).toBe(1);

    expect(res.splitDeniedErr).toMatch(/observer access denied/i);
    expect(res.splitAllowedErr).toMatch(/does not resolve to a single 100% version/i);
    expect(res.splitAllowedObsCount).toBe(1);

    expect(res.unknownDeniedErr).toMatch(/observer access denied/i);
    expect(res.unknownAllowedErr).toMatch(/settings returned 404 and version history could not be verified/i);
    expect(res.unknownAllowedObsCount).toBe(1);

    expect(res.rawHasVersionsDeniedErr).toMatch(/observer access denied/i);
    expect(res.rawHasVersionsAllowedErr).toMatch(/has uploaded versions, but script content download returned 404/i);
    expect(res.rawHasVersionsAllowedObsCount).toBe(1);

    expect(res.rawUnknownDeniedErr).toMatch(/observer access denied/i);
    expect(res.rawUnknownAllowedErr).toMatch(/script content download returned 404 and version history could not be read/i);
    expect(res.rawUnknownAllowedObsCount).toBe(1);

    expect(res.okDeniedErr).toMatch(/observer access denied/i);
    expect(res.okCompatibilityDate).toBe("2026-01-20");
    expect(res.okAllowedSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker/${res.okFallbackWId}`,
      `account/${ACCOUNT_ID}/worker-versions/${res.okFallbackWId}`,
      `account/${ACCOUNT_ID}/worker/${res.okFallbackWId}/version/${res.activeVersionId}`,
    ]);
    expect(res.ok200OmittedDeniedErr).toMatch(/observer access denied/i);
    const ok200OmittedSettings = JSON.parse(res.ok200OmittedSettingsJson);
    expect(ok200OmittedSettings.compatibilityDate).toBe("2026-02-01");
    expect(ok200OmittedSettings.observabilityEnabled).toBe(true);
    expect(ok200OmittedSettings.bindings).toEqual([{ name: "ACTIVE_KV", type: "kv_namespace" }]);
    expect(res.ok200OmittedAllowedSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker/${res.ok200OmittedWId}`,
      `account/${ACCOUNT_ID}/worker-versions/${res.ok200OmittedWId}`,
      `account/${ACCOUNT_ID}/worker/${res.ok200OmittedWId}/version/${res.activeVersionId}`,
    ]);

    const zero200OmittedSettings = JSON.parse(res.zero200OmittedSettingsJson);
    expect(zero200OmittedSettings.compatibilityDate).toBe("2026-02-02");
    expect(zero200OmittedSettings.bindings).toEqual([]);
    expect(res.zero200OmittedAllowedSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker/${res.zero200OmittedWId}`,
      `account/${ACCOUNT_ID}/worker-versions/${res.zero200OmittedWId}`,
    ]);

    expect(res.split200OmittedDeniedErr).toMatch(/observer access denied/i);
    const split200OmittedSettings = JSON.parse(res.split200OmittedSettingsJson);
    expect(split200OmittedSettings.compatibilityDate).toBe("2026-02-03");
    expect(split200OmittedSettings.bindings).toBeNull();
    expect(res.split200OmittedAllowedSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker/${res.split200OmittedWId}`,
      `account/${ACCOUNT_ID}/worker-versions/${res.split200OmittedWId}`,
    ]);

    expect(res.activeOmitted200DeniedErr).toMatch(/observer access denied/i);
    const activeOmitted200Settings = JSON.parse(res.activeOmitted200SettingsJson);
    expect(activeOmitted200Settings.compatibilityDate).toBe("2026-02-04");
    expect(activeOmitted200Settings.bindings).toBeNull();
    expect(res.activeOmitted200AllowedSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker/${res.activeOmitted200WId}`,
      `account/${ACCOUNT_ID}/worker-versions/${res.activeOmitted200WId}`,
      `account/${ACCOUNT_ID}/worker/${res.activeOmitted200WId}/version/${res.activeVersionId}`,
    ]);
    expect(res.transientErr200DeniedErr).toMatch(/observer access denied/i);
    const transientErr200Settings = JSON.parse(res.transientErr200SettingsJson);
    expect(transientErr200Settings.compatibilityDate).toBe("2026-02-05");
    expect(transientErr200Settings.observabilityEnabled).toBe(true);
    expect(transientErr200Settings.bindings).toBeNull();
    expect(res.transientErr200AllowedSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker/${res.transientErr200WId}`,
      `account/${ACCOUNT_ID}/worker-versions/${res.transientErr200WId}`,
    ]);
    expect(res.identityErr200Err).toMatch(/no longer matches its pinned identity/i);
    expect(res.version503Omitted200DeniedErr).toMatch(/observer access denied/i);
    const version503Omitted200Settings = JSON.parse(res.version503Omitted200SettingsJson);
    expect(version503Omitted200Settings.compatibilityDate).toBe("2026-02-07");
    expect(version503Omitted200Settings.observabilityEnabled).toBe(true);
    expect(version503Omitted200Settings.bindings).toBeNull();
    expect(res.version503Omitted200AllowedSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker/${res.version503Omitted200WId}`,
      `account/${ACCOUNT_ID}/worker-versions/${res.version503Omitted200WId}`,
    ]);
    expect(res.legacy503Omitted200DeniedErr).toMatch(/observer access denied/i);
    const legacy503Omitted200Settings = JSON.parse(res.legacy503Omitted200SettingsJson);
    expect(legacy503Omitted200Settings.compatibilityDate).toBe("2026-02-08");
    expect(legacy503Omitted200Settings.bindings).toBeNull();
    expect(res.legacy503Omitted200AllowedSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker/${res.legacy503Omitted200WId}`,
      `account/${ACCOUNT_ID}/worker-versions/${res.legacy503Omitted200WId}`,
      `account/${ACCOUNT_ID}/worker/${res.legacy503Omitted200WId}/version/${res.activeVersionId}`,
    ]);
    expect(res.versions503Omitted200DeniedErr).toMatch(/observer access denied/i);
    const versions503Omitted200Settings = JSON.parse(res.versions503Omitted200SettingsJson);
    expect(versions503Omitted200Settings.compatibilityDate).toBe("2026-02-09");
    expect(versions503Omitted200Settings.bindings).toBeNull();
    expect(res.versions503Omitted200AllowedSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker/${res.versions503Omitted200WId}`,
    ]);
  });

  it("gates uploadVersion/setSubdomain live-state errors behind observer auth and preserves pagination bounds when page 2 omits result_info (Round 29)", async () => {
    const readScopes = ["offline_access", "workers-scripts.metadata_read", "workers-scripts.content_read"];
    const editorUserId = await seedOAuthUser("r29-editor", [...readScopes, "workers-scripts.edit"]);
    const seedWithToken = async (label: string, token: string, scopes: string[]): Promise<string> => {
      const id = env.USER_ACCOUNT.idFromName(`prod-${label}`);
      await runInDurableObject(env.USER_ACCOUNT.get(id), (account, state) => {
        state.storage.kv.put("refreshToken", `refresh-${label}`);
        state.storage.kv.put("accessToken", { token, expires: Date.now() + 3_600_000 });
        state.storage.kv.put("grantedScopes", scopes);
        state.storage.kv.put("identity", { id: `cf-user-${label}`, email: `${label}@example.com`, displayName: label });
        void account;
      });
      return id.toString();
    };
    const deniedObserverId = await seedWithToken("r29-denied", "oauth-r29-denied", readScopes);
    const allowedObserverId = await seedWithToken("r29-allowed", "oauth-r29-allowed", readScopes);
    const hooks = env.TEST_HOOKS.getByName("r29-auth-and-pagination");
    const res = await hooks.runRound29AuthAndPaginationBoundsScenario(editorUserId, deniedObserverId, allowedObserverId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.deniedMissingRemoveErr).toMatch(/Observer access denied/i);
    expect(res.deniedPresentRemoveErr).toMatch(/Observer access denied/i);
    expect(res.allowedMissingRemoveErr).toMatch(/Cannot remove binding "NO_SUCH_BINDING"/i);
    expect(res.allowedMissingObsCount).toBeGreaterThan(0);
    expect(res.deniedAssetsErr).toMatch(/Observer access denied/i);
    expect(res.deniedSecretScopeErr).toMatch(/Observer access denied/i);
    expect(res.deniedZeroAliasErr).toMatch(/Observer access denied/i);
    expect(res.deniedSubdomainErr).toMatch(/Observer access denied/i);
    expect(res.allowedSubdomainErr).toMatch(/subdomain state could not be verified/i);
    expect(res.allowedSubObsCount).toBeGreaterThan(0);
    expect(res.stitchedIds).toEqual(res.expectedPagIds);
    expect(res.emptyPage2Err).not.toBeNull();
  });

  it("gates uploadVersion export errors and deploy/rollback/delete preflight behind observer auth and requires full subkeys for partial limits override", async () => {
    const readScopes = ["offline_access", "workers-scripts.metadata_read", "workers-scripts.content_read"];
    const adminUserId = await seedOAuthUser("pf-admin", [...readScopes, "workers-scripts.edit", "workers-scripts.admin"]);
    const seedWithToken = async (label: string, token: string, scopes: string[]): Promise<string> => {
      const id = env.USER_ACCOUNT.idFromName(`prod-${label}`);
      await runInDurableObject(env.USER_ACCOUNT.get(id), (account, state) => {
        state.storage.kv.put("refreshToken", `refresh-${label}`);
        state.storage.kv.put("accessToken", { token, expires: Date.now() + 3_600_000 });
        state.storage.kv.put("grantedScopes", scopes);
        state.storage.kv.put("identity", { id: `cf-user-${label}`, email: `${label}@example.com`, displayName: label });
        void account;
      });
      return id.toString();
    };
    const deniedObserverId = await seedWithToken("pf-denied", "oauth-pf-denied", readScopes);
    const allowedObserverId = await seedWithToken("pf-allowed", "oauth-pf-allowed", readScopes);
    const hooks = env.TEST_HOOKS.getByName("preflight-auth-and-partial-limits");
    const res = await hooks.runPreflightAuthAndPartialLimitsScenario(adminUserId, deniedObserverId, allowedObserverId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    const expectedPreflightSubs = [
      `account/${ACCOUNT_ID}/worker/${res.delWId}`,
      `account/${ACCOUNT_ID}/worker/${res.delWId}/version/31313131-0001-4000-8000-000000000001`,
    ];
    expect(res.doDeniedErr).toMatch(/Observer access denied/i);
    expect(res.doDeniedErr).not.toMatch(/SecretRoomDO/);
    expect(res.doAllowedErr).toMatch(/SecretRoomDO|exports/i);
    expect(res.doAllowedObsCount).toBeGreaterThan(0);

    expect(res.partialLimitsErr).toMatch(/limits\.subrequests/i);
    expect(res.subClearVersionId).toMatch(/^prov:ver:/);
    expect(res.fullLimitsVersionId).toMatch(/^prov:ver:/);
    expect(res.nullLimitsVersionId).toMatch(/^prov:ver:/);

    expect(res.deployRefuseDeniedErr).toMatch(/Observer access denied/i);
    expect(res.deployRefuseAllowedErr).toMatch(/not in the deployable versions list/i);
    expect(res.deployRefuseAllowedObsCount).toBeGreaterThan(0);
    expect(res.deploySubmitDeniedErr).toMatch(/Observer access denied/i);
    expect(res.deploySubmitStatus).toBe("submitted");
    expect(res.deploySubmitSubresources).toEqual(expectedPreflightSubs);

    expect(res.rollbackRefuseDeniedErr).toMatch(/Observer access denied/i);
    expect(res.rollbackRefuseAllowedErr).toMatch(/not in the deployable versions list/i);
    expect(res.rollbackRefuseAllowedObsCount).toBeGreaterThan(0);
    expect(res.rollbackSubmitDeniedErr).toMatch(/Observer access denied/i);
    expect(res.rollbackSubmitStatus).toBe("submitted");
    expect(res.rollbackSubmitSubresources).toEqual(expectedPreflightSubs);

    expect(res.deleteRefuseDeniedErr).toMatch(/Observer access denied/i);
    expect(res.deleteRefuseAllowedErr).toMatch(/settings could not be verified/i);
    expect(res.deleteRefuseAllowedObsCount).toBeGreaterThan(0);
    expect(res.deleteSubmitDeniedErr).toMatch(/Observer access denied/i);
    expect(res.deleteSubmitStatus).toBe("submitted");
    expect(res.deleteSubmitSubresources).toEqual([`account/${ACCOUNT_ID}/worker/${res.delWId}`]);
  });

  it("authorizes exact version UUID on getVersion/getScriptContent and allows legacy-only deleteScript without modern version probe (Round 31)", async () => {
    const readScopes = ["offline_access", "workers-scripts.metadata_read", "workers-scripts.content_read"];
    const adminUserId = await seedOAuthUser("r31-admin", [...readScopes, "workers-scripts.edit", "workers-scripts.admin"]);
    const seedWithToken = async (label: string, token: string, scopes: string[]): Promise<string> => {
      const id = env.USER_ACCOUNT.idFromName(`prod-${label}`);
      await runInDurableObject(env.USER_ACCOUNT.get(id), (account, state) => {
        state.storage.kv.put("refreshToken", `refresh-${label}`);
        state.storage.kv.put("accessToken", { token, expires: Date.now() + 3_600_000 });
        state.storage.kv.put("grantedScopes", scopes);
        state.storage.kv.put("identity", { id: `cf-user-${label}`, email: `${label}@example.com`, displayName: label });
        void account;
      });
      return id.toString();
    };
    const latestOnlyObserverId = await seedWithToken("r31-latest", "oauth-r31-latest-only", readScopes);
    const fullObserverId = await seedWithToken("r31-full", "oauth-r31-full", readScopes);
    const hooks = env.TEST_HOOKS.getByName("round31-version-auth-legacy-delete");
    const res = await hooks.runRound31VersionAuthAndLegacyDeleteScenario(adminUserId, latestOnlyObserverId, fullObserverId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Finding 1: observer with access to `latest` (v2) but 403 on v1 is denied on both getVersion(v1) and getScriptContent({ versionId: v1 }),
    // while allowed on latest getScriptContent() with exact resolved version UUID.
    expect(res.latestOnlyGetV1Err).toMatch(/Observer access denied/i);
    expect(res.latestOnlyContentV1Err).toMatch(/Observer access denied/i);
    expect(res.latestContentResolved).toEqual(["index.js"]);
    expect(res.latestContentSubresources).toEqual([`account/${ACCOUNT_ID}/worker-content/${res.modWId}/version/${res.v2}`]);

    // Observer permitted on v1 succeeds and records exact versioned subresources.
    expect(res.fullVerV1Id).toBe(res.v1);
    expect(res.fullVerV1Subresources).toEqual([`account/${ACCOUNT_ID}/worker/${res.modWId}/version/${res.v1}`]);
    expect(res.fullContentV1Files).toEqual(["index.js"]);
    expect(res.fullContentV1Subresources).toEqual([`account/${ACCOUNT_ID}/worker-content/${res.modWId}/version/${res.v1}`]);

    // Finding 2: legacy-only deleteScript succeeds when modern /versions and /versions/latest return 404,
    // and authorizes only the bound worker subresource (never requesting modern worker-version).
    expect(res.legDeleteStatus).toBe("submitted");
    expect(res.legDeleteSubresources).toEqual([`account/${ACCOUNT_ID}/worker/${res.legWId}`]);
  });

  it("keeps resolved provider UUIDs out of pre-auth errors and paginates short listVersions pages without result_info", async () => {
    const editorUserId = await seedOAuthUser("handle-privacy-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("handle-privacy-short-page");
    const res = await hooks.runHandlePrivacyAndShortPageScenario(editorUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    for (const err of [
      res.noModernModulesErr,
      res.legacyNotLatestErr,
      res.raw404Err,
      res.rawEmptyErr,
      res.contentNotFoundErr,
    ]) {
      expect(err).not.toBeNull();
      expect(err).toContain(res.provId);
      expect(err).not.toContain(res.resolvedUuid);
    }
    for (const err of [res.contentMismatchErr, res.versionMismatchErr, res.uploadMismatchErr]) {
      expect(err).toMatch(/mismatched (legacy )?version ID/i);
      expect(err).not.toContain(res.provId);
      expect(err).not.toContain(res.resolvedUuid);
    }
    expect(res.versionNotFoundErr).not.toBeNull();
    expect(res.versionNotFoundErr).not.toContain(res.resolvedUuid);
    expect(res.okContentVersionId).toBe(res.resolvedUuid);
    expect(res.okVersionId).toBe(res.resolvedUuid);
    expect(res.shortListIds).toEqual(res.shortListExpectedIds);
    expect(res.shortListPages).toEqual([1, 2, 3]);
  });

  it("authorizes staged getVersion against exact source UUID after latest advances and refuses indeterminate setSubdomain at staging and apply", async () => {
    const readScopes = ["offline_access", "workers-scripts.metadata_read", "workers-scripts.content_read"];
    const editorUserId = await seedOAuthUser("exact-src-ed", [...readScopes, "workers-scripts.edit"]);
    const seedWithToken = async (label: string, token: string): Promise<string> => {
      const id = env.USER_ACCOUNT.idFromName(`prod-${label}`);
      await runInDurableObject(env.USER_ACCOUNT.get(id), (account, state) => {
        state.storage.kv.put("refreshToken", `refresh-${label}`);
        state.storage.kv.put("accessToken", { token, expires: Date.now() + 3_600_000 });
        state.storage.kv.put("grantedScopes", readScopes);
        state.storage.kv.put("identity", { id: `cf-user-${label}`, email: `${label}@example.com`, displayName: label });
        void account;
      });
      return id.toString();
    };
    const obsAOnlyId = await seedWithToken("obs-ver-a-only", "oauth-obs-a-only");
    const obsBOnlyId = await seedWithToken("obs-ver-b-only", "oauth-obs-b-only");
    const hooks = env.TEST_HOOKS.getByName("exact-src-and-indeterminate-subdomain");
    const res = await hooks.runStagedVersionAuthAndSubdomainIndeterminateScenario(editorUserId, obsAOnlyId, obsBOnlyId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Exact source version UUID on getVersion(provisionalId) after newer version B becomes latest (stored sourceSubresources + fallback path)
    expect(res.storedDeniedErr).toMatch(/Observer access denied/i);
    expect(res.storedAllowedId).toBe(res.provId);
    expect(res.storedAllowedSubs).toContain(`account/${ACCOUNT_ID}/worker/${res.wId}/version/${res.versionA}`);
    expect(res.storedAllowedSubs.some((s) => s.includes("/worker-version/"))).toBe(false);
    expect(res.fallbackDeniedErr).toMatch(/Observer access denied/i);
    expect(res.fallbackAllowedId).toBe(res.provId);
    expect(res.fallbackAllowedSubs).toEqual([
      `account/${ACCOUNT_ID}/worker/${res.wId}`,
      `account/${ACCOUNT_ID}/worker/${res.wId}/version/${res.versionA}`,
    ]);

    // setSubdomain staging refuses modern/legacy disagreement on enabled or previews_enabled even with explicit previewsEnabled
    for (const err of [
      res.enabledConflictTrueErr,
      res.enabledConflictFalseErr,
      res.previewsConflictTrueErr,
      res.previewsConflictFalseErr,
    ]) {
      expect(err).toMatch(/subdomain state could not be verified/i);
    }
    expect(res.conflictQueuedCount).toBe(0);

    // setSubdomain applyAction refuses null baseline fields when live modern/legacy disagree without dispatching POST
    expect(res.applyNullBaselineErr).toMatch(/subdomain state could not be verified/i);
    expect(res.applySubdomainPosts).toBe(0);
  });

  it("rechecks live Admin/Editor scope and authority on reconcileStagedSubmission apply before clearing staged records or upload files", async () => {
    const adminUserId = await seedOAuthUser("r36-reconcile-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const editorUserId = await seedOAuthUser("r36-reconcile-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
      "workers-scripts.edit",
    ]);
    const hooks = env.TEST_HOOKS.getByName("r36-reconcile-scope");
    const ids = { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME };
    const staged = await hooks.stageReconcileStagedScopeCases(adminUserId, editorUserId, ids);
    expect(staged.deleteReconcileStatus).toBe("submitted");
    expect(staged.secretReconcileStatus).toBe("submitted");
    expect(staged.secretAllocsBefore).toBeGreaterThan(0);
    expect(staged.plainReconcileStatus).toBe("submitted");
    expect(staged.plainAllocsBefore).toBeGreaterThan(0);

    // 1. Narrow admin user to Editor-only scopes (same authority ID, Admin scope lost)
    const adminAccountId = env.USER_ACCOUNT.idFromString(adminUserId);
    await runInDurableObject(env.USER_ACCOUNT.get(adminAccountId), (_account, state) => {
      state.storage.kv.put("grantedScopes", [
        "offline_access",
        "workers-scripts.metadata_read",
        "workers-scripts.content_read",
        "workers-scripts.edit",
      ]);
    });

    // Already-approved reconcileStagedSubmission cards for staged deleteScript and secret-replacing uploadVersion must fail closed
    const delDowngraded = await hooks.applyOrResubmitReconcileStagedScopeStep(
      adminUserId,
      ids,
      "delete",
      staged.deleteReconcileActionId,
    );
    expect(delDowngraded.applyErr).toMatch(/Workers Admin/i);

    const secDowngraded = await hooks.applyOrResubmitReconcileStagedScopeStep(
      adminUserId,
      ids,
      "secretUpload",
      staged.secretReconcileActionId,
    );
    expect(secDowngraded.applyErr).toMatch(/Workers Admin/i);
    // Staged upload files must NOT be deleted when apply fails closed
    expect(secDowngraded.allocsAfter).toBe(staged.secretAllocsBefore);

    // 2. Narrow editor user to read-only scopes (same authority ID, Editor scope lost)
    const editorAccountId = env.USER_ACCOUNT.idFromString(editorUserId);
    await runInDurableObject(env.USER_ACCOUNT.get(editorAccountId), (_account, state) => {
      state.storage.kv.put("grantedScopes", [
        "offline_access",
        "workers-scripts.metadata_read",
        "workers-scripts.content_read",
      ]);
    });
    const plainDowngraded = await hooks.applyOrResubmitReconcileStagedScopeStep(
      editorUserId,
      ids,
      "plainUpload",
      staged.plainReconcileActionId,
    );
    expect(plainDowngraded.applyErr).toMatch(/Workers Editor/i);
    expect(plainDowngraded.allocsAfter).toBe(staged.plainAllocsBefore);

    // 3. Restore Editor-only scopes on editor user: non-Admin staged upload still succeeds without Admin scope
    await runInDurableObject(env.USER_ACCOUNT.get(editorAccountId), (_account, state) => {
      state.storage.kv.put("grantedScopes", [
        "offline_access",
        "workers-scripts.metadata_read",
        "workers-scripts.content_read",
        "workers-scripts.edit",
      ]);
    });
    const plainApplied = await hooks.applyOrResubmitReconcileStagedScopeStep(
      editorUserId,
      ids,
      "plainUpload",
      staged.plainReconcileActionId,
    );
    expect(plainApplied.applyErr).toBeNull();
    expect(plainApplied.allocsAfter).toBe(0);
    const plainDone = await hooks.applyOrResubmitReconcileStagedScopeStep(editorUserId, ids, "plainUpload", null);
    expect(plainDone.resubmitStatus).toBe("no_staged");

    // 4. Restore Admin scopes on admin user: both staged records remain intact and now reconcile cleanly
    await runInDurableObject(env.USER_ACCOUNT.get(adminAccountId), (_account, state) => {
      state.storage.kv.put("grantedScopes", [
        "offline_access",
        "workers-scripts.metadata_read",
        "workers-scripts.content_read",
        "workers-scripts.edit",
        "workers-scripts.admin",
      ]);
    });
    const delApplied = await hooks.applyOrResubmitReconcileStagedScopeStep(
      adminUserId,
      ids,
      "delete",
      staged.deleteReconcileActionId,
    );
    expect(delApplied.applyErr).toBeNull();
    const delDone = await hooks.applyOrResubmitReconcileStagedScopeStep(adminUserId, ids, "delete", null);
    expect(delDone.resubmitStatus).toBe("no_staged");

    const secApplied = await hooks.applyOrResubmitReconcileStagedScopeStep(
      adminUserId,
      ids,
      "secretUpload",
      staged.secretReconcileActionId,
    );
    expect(secApplied.applyErr).toBeNull();
    expect(secApplied.allocsAfter).toBe(0);
    const secDone = await hooks.applyOrResubmitReconcileStagedScopeStep(adminUserId, ids, "secretUpload", null);
    expect(secDone.resubmitStatus).toBe("no_staged");
  });

  it("lists Worker secrets, deletes one after approval, and refuses unsafe deployment states", async () => {
    const adminUserId = await seedOAuthUser("worker-secret-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const res = await env.TEST_HOOKS.getByName("worker-secrets").runWorkerSecretScenario(adminUserId, { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME });
    expect(res.listed).toEqual([{ name: "STRIPE_API_KEY", type: "secret_text" }]);
    expect(res.missing).toMatch(/no such secret exists/);
    expect(res.blank).toMatch(/must be non-empty/);
    expect(res.stagedBefore).toBe(0);
    expect(res.submitted).toEqual({ scriptName: expect.any(String), name: "STRIPE_API_KEY", status: "submitted" });
    expect(res.deletesWhilePending).toBe(0);
    expect(res.deletes).toEqual(["STRIPE_API_KEY"]);
    expect(res.refusals["omitted"]).toMatch(/could not be verified/);
    expect(res.refusals["undeployed"]).toMatch(/latest version is not the deployed one/);
    expect(res.refusals["noDeploymentId"]).toMatch(/deployment/);
    for (const key of ["split", "partial", "malformed"]) expect(res.refusals[key]).toMatch(/gradual deployment is active/);
    expect(res.omittedList).toMatch(/Retry listSecrets once/);
    expect(res.emptyList).toEqual([]);
    expect(res.driftErr).toMatch(/changed after approval/);
    expect(res.reshapedErr).toMatch(/changed after approval: a gradual deployment/);
    expect(res.fullCard).toContain(`version ${res.oldest} can no longer be rolled back to`);
    expect(res.roomyCard).not.toContain("Rollback window");
    expect(res.fullErr).toBeNull();
    expect(res.shiftedErr).toMatch(/would now displace a different old version/);
    expect(res.windowDeletes).toEqual(["ws-full"]);
    // A refusal needs access to the version details it came from. Listing versions
    // is a separate permission, neither sufficient nor required here.
    expect(res.access.listOnly).toEqual({ err: expect.stringMatching(/version read denied/), staged: 0 });
    expect(res.access.detailOnly).toEqual({ err: expect.stringMatching(/latest version is not the deployed one/), staged: 0 });
    expect(res.access.legacyWithoutModern).toEqual({ err: null, staged: 1 });
    expect(res.access.legacyWithoutDetail).toEqual({ err: expect.stringMatching(/version read denied/), staged: 0 });
    // An error raised by a version read needs the same access as a refusal.
    expect.soft(res.access.errorWithDetail).toEqual({ err: expect.stringMatching(/mismatched legacy version ID/), staged: 0 });
    expect.soft(res.access.errorWithoutDetail).toEqual({ err: expect.stringMatching(/version read denied/), staged: 0 });
    expect.soft(res.access.pinnedErrorWithDetail).toEqual({ err: expect.stringMatching(/HTTP 500/), staged: 0 });
    expect.soft(res.access.pinnedErrorWithoutDetail).toEqual({ err: expect.stringMatching(/version read denied/), staged: 0 });
    expect.soft(res.access.latestErrorWithoutDetail).toEqual({ err: expect.stringMatching(/version read denied/), staged: 0 });
    // Neither failure says anything about a version, so neither may record access
    // to one: a missing version can never be verified for later collaborators.
    expect.soft(res.access.missingDetail).toEqual({ err: expect.stringMatching(/could not be verified/), staged: 0 });
    expect.soft(res.access.historyError).toEqual({ err: expect.stringMatching(/could not be verified/), staged: 0 });
    // Old versions are read last, so their failure cannot hide a refusal.
    expect.soft(res.access.refusalDespiteHistoryError).toEqual({ err: expect.stringMatching(/latest version is not the deployed one/), staged: 0 });
    // A failed settings read says nothing about versions, so it needs no version access.
    expect.soft(res.access.settingsErrorWithoutVersions).toEqual({ err: expect.stringMatching(/HTTP 500/), staged: 0 });
    // This refusal says nothing about old versions, so it must not depend on access to them.
    expect.soft(res.access.refusalWithoutHistory).toEqual({ err: expect.stringMatching(/latest version is not the deployed one/), staged: 0 });
    expect.soft(res.racedErr).toMatch(/changed after approval/);
    expect.soft(res.storeErr).toMatch(/no such secret exists/);
    expect(res.historyErr).toMatch(/version history denied/);
    expect(res.stagedWithoutHistory).toBe(0);
    expect(res.missing).not.toContain("NOPE");
    for (const key of ["split", "undeployed"]) expect(res.refusals[key]).toMatch(/do not promote it just for this/);
  });

  it("warns approvers when uploadVersion replaces or removes secrets and authorizes observer on sourceSubresources", async () => {
    const adminUserId = await seedOAuthUser("sec-card-admin", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.content_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const hooks = env.TEST_HOOKS.getByName("sec-card");
    const res = await hooks.runUploadSecretReplacementApprovalCardScenario(adminUserId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // 1. Explicit non-secret binding replacing a same-name live secret with keepBindings: true
    expect(res.replaceAutoApprovable).toBe(false);
    expect(res.replaceCard).toContain("Replaces existing Worker secrets with non-secret bindings.");
    expect(res.replaceCard).toContain("Keep inherited bindings");
    expect(res.replaceCard).toContain("true (explicit bindings overwrite same-name secrets)");
    expect(res.replaceCard).toContain("Secret impact");
    expect(res.replaceCard).toContain(
      "replaces existing Worker secret(s) with non-secret binding(s): STRIPE_API_KEY (the new version will no longer have these secrets)",
    );
    expect(res.replaceCard).toContain("Approval note");
    expect(res.replaceCard).not.toContain("WEBHOOK_SECRET");
    expect(res.replaceObservedSubs.some((s) => s.includes(res.replaceWorkerId))).toBe(true);
    expect(res.replaceObservedSubs.some((s) => s.includes(res.versionId))).toBe(true);

    // 2. Observer denial blocks both secret-replacing and non-secret binding uploads (no secret-name oracle)
    expect(res.deniedErr).toMatch(/observer denied secret-replacement read/);
    expect(res.nonSecretDeniedErr).toMatch(/observer denied secret-replacement read/);
    expect(res.deniedStagedCount).toBe(0);

    // 3. keepBindings: false warns on both replaced and removed secrets without duplicates
    expect(res.dropAutoApprovable).toBe(false);
    expect(res.dropCard).toContain("Replaces and removes existing Worker secrets.");
    expect(res.dropCard).toContain("Keep inherited bindings");
    expect(res.dropCard).toContain("replaces existing Worker secret(s) with non-secret binding(s): STRIPE_API_KEY");
    expect(res.dropCard).toContain("removes existing Worker secret(s): WEBHOOK_SECRET");
    expect(res.dropCard).toContain("(the new version will no longer have these secrets)");
    expect(res.dropCard).not.toContain("removes existing Worker secret(s): STRIPE_API_KEY");

    // 4. Unverified live secrets warn approvers and authorize observer on sourceSubresources
    expect(res.unverifiedAutoApprovable).toBe(false);
    expect(res.unverifiedCard).toContain("Existing Worker secrets could not be verified; may remove or replace live secrets.");
    expect(res.unverifiedCard).toContain("Secret impact");
    expect(res.unverifiedCard).toContain(
      "existing Worker secrets could not be verified; this upload may remove or replace live Worker secrets",
    );
    expect(res.unverifiedObservedSubs.some((s) => s.includes(res.unverifiedWorkerId))).toBe(true);
    expect(res.unverifiedObservedSubs.some((s) => s.includes(res.versionId))).toBe(true);

    // 5. Large Explicit bindings + Remove bindings saturating the 24 KiB upload-card budget still preserve summary warning and bounded Secret impact
    expect(res.bigAutoApprovable).toBe(false);
    expect(res.bigDescriptionIsComplete).toBe(false);
    expect(res.bigDescription).toContain("Replaces and removes existing Worker secrets.");
    expect(res.bigCard).toContain("Secret impact");
    expect(res.bigCard).toContain("LIVE_SECRET_01");
    expect(res.bigCard).toContain("(+1 more)");
    expect(res.bigCard).toContain("removes existing Worker secret(s): LIVE_SECRET_22, LIVE_SECRET_23, LIVE_SECRET_24, LIVE_SECRET_25");
  });
});

