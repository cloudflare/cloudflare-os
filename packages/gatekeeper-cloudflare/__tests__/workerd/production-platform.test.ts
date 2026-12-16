// End-to-end workerd tests for all 3 Cloudflare gatekeepers, step-up OAuth, Workers Deploy
// actions, secret encryption/erasure, single-pending-mutation guard, drift/expiry, and Worker
// script creation.

import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ALL_CLOUDFLARE_RESOURCES } from "../../src/resources.js";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const OTHER_ACCOUNT_ID = "fedcba9876543210fedcba9876543210";
const SCRIPT_NAME = "billing-worker";
const WORKER_NAME = "edge-api";

const hooks = env.TEST_HOOKS.getByName("prod-platform");

async function seedOAuthUser(
  label: string,
  scopes: string[] = [
    "offline_access",
    "workers-observability.read",
    "workers-scripts.metadata_read",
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
      id: `cf-user-${label}`,
      email: "dev@example.com",
      displayName: "dev@example.com",
    });
    void account;
  });
  return id.toString();
}

describe("Cloudflare production platform gatekeepers (workerd)", () => {
  it("routes all 3 resource URLs through getGatekeeperClassFor with valid types, describe, and fail-closed observer verification", async () => {
    const userObjectId = await seedOAuthUser("inspect-all");
    const res = await hooks.inspectAllProductionGatekeepers(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      workerName: WORKER_NAME,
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
    const autoByResource = Object.fromEntries(
      res.entries.map((e) => [e.resourceId, e.autoApprovable.map((a) => a.tag)]),
    );
    expect(autoByResource["worker-script"]).toContain("worker.version.upload");
  });

  it("starts all 3 resource configurators and lists accounts using Cloudflare OAuth", async () => {
    const userObjectId = await seedOAuthUser("configurators");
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
    const res = await hooks.runOAuthScopeElevationScenario(userObjectId);
    expect(res.obsAlreadyGranted).toBe(true);
    expect(res.hasElevateUrl).toBe(true);
    expect(res.requestedScopes).toContain("workers-observability.read");
    expect(res.requestedScopes).toContain("workers-scripts.metadata_read");
    expect(res.requestedScopes).toContain("workers-scripts.edit");
    expect(res.partialScopePreserved).toBe(true);
  });

  it("executes Workers Deploy reads, upload tiers, canary deploy/rollback, encrypted secret lifecycle, and destructive actions end-to-end", async () => {
    const userObjectId = await seedOAuthUser("workers-deploy-e2e");
    const res = await hooks.runWorkersDeployScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.contentFormat).toBe("multipart");
    expect(res.contentModules).toBe(2);
    expect(res.binaryOmitted).toBe(true);
    expect(res.settingsCompatDate).toBe("2026-01-15");
    expect(res.settingsBindingsCount).toBe(2);
    expect(res.subdomainEnabled).toBe(true);
    expect(res.subdomainPreviewsEnabled).toBe(false);
    expect(res.versionsCount).toBe(1);
    expect(res.versionBindingsCount).toBe(2);
    expect(res.deploymentsCount).toBe(1);
    expect(res.secretsCount).toBe(2);
    // Thread #11: listSecrets strips upstream `text` and `key_jwk` secret values
    expect(res.secrets).toEqual([
      { name: "STRIPE_API_KEY", type: "secret_text" },
      { name: "SIGNING_KEY", type: "secret_key" },
    ]);
    expect(JSON.stringify(res.secrets)).not.toContain("sk_live_upstream_list_secret_must_strip");
    expect(JSON.stringify(res.secrets)).not.toContain("upstream_jwk_secret_must_strip");
    const pinnedWorkerId = "worker-uuid-1234";
    const v1 = "00000001-0001-4000-8000-000000000001";
    expect(res.obsSubresources).toEqual([
      `account/${ACCOUNT_ID}/worker-content/${pinnedWorkerId}/version/${v1}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/legacy-version/${v1}`,
      `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/version/${v1}`,
    ]);
    // Code-only upload auto-approved when previews disabled; preserves inherited bindings + runtime settings
    expect(res.codeUploadTag).toBe("worker.version.upload");
    expect(res.codeUploadAutoApprovable).toBe(true);
    expect(res.uploadedKeepBindings).toEqual(
      expect.arrayContaining(["kv_namespace", "secret_text", "plain_text", "json"]),
    );
    expect(JSON.parse(res.uploadedLimitsJson)).toEqual({ cpu_ms: 50 });
    expect(res.uploadedModuleText).toContain('Response("v2")');
    // Config-change upload escalates to manual approval; reject releases staged blobs
    expect(res.cfgUploadTag).toBe("worker.version.upload_config");
    expect(res.cfgUploadAutoApprovable).toBe(false);
    expect(res.filesAfterRejectCount).toBe(0);
    // Canary deploy + rollback
    expect(res.deployAutoApprovable).toBe(false);
    expect(res.rollbackAutoApprovable).toBe(false);
    expect(res.deployBodiesCount).toBe(2);
    // Secret lifecycle: encrypted in KV while pending (never plaintext in description or KV), key lease + ciphertext erased on apply or reject
    expect(res.secretAutoApprovable).toBe(false);
    expect(res.secretAwaitDecision).toBe(true);
    expect(res.secretLeakedInDesc).toBe(false);
    expect(res.secretLeakedInKv).toBe(false);
    expect(res.rawPendingSecretIsEncrypted).toBe(true);
    expect(res.secretJournalHasHandle).toBe(true);
    expect(res.secretJournalHasLength).toBe(true);
    expect(res.secretJournalLeakedPlaintext).toBe(false);
    expect(res.secretKeyLeasesAfterSubmitCount).toBe(1);
    expect(res.pendingKeysBeforeApplyCount).toBe(1);
    expect(res.pendingKeysAfterApplyCount).toBe(0);
    expect(res.secretKeyLeasesAfterApplyCount).toBe(0);
    expect(res.pendingKeysAfterRejectCount).toBe(0);
    expect(res.secretKeyLeasesAfterRejectCount).toBe(0);
    expect(res.secretPutCount).toBe(1);
    expect(res.secretPutMatchedValue).toBe(true);
    // Destructive actions require manual approval
    expect(res.delSecAutoApprovable).toBe(false);
    expect(res.delSecAwaitDecision).toBe(true);
    expect(res.secretDeleted).toBe(true);
    expect(res.delScriptAutoApprovable).toBe(false);
    expect(res.scriptDeleted).toBe(true);
  });

  it("enforces single-pending-mutation guard, live drift detection, stale blob expiry, and fail-closed preview gate", async () => {
    const userObjectId = await seedOAuthUser("workers-guard-drift");
    const res = await hooks.runGuardDriftAndExpiryScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.secondPendingError).toMatch(/pending/i);
    expect(res.driftError).toMatch(/latest version changed/i);
    expect(res.filesAfterDriftFailCount).toBe(0);
    expect(res.filesBeforeBackdateCount).toBeGreaterThan(0);
    expect(res.filesAfterExpiryCount).toBe(0);
    expect(res.previewUploadAutoApprovable).toBe(false);
    expect(res.raceSucceededCount).toBe(1);
    expect(res.actionsAddedByRace).toBe(1);
    expect(res.raceErrors).toHaveLength(1);
    expect(res.raceErrors[0]).toMatch(/pending/i);
  });

  it("expires staged secret key leases via UserAccount.alarm() and retires expired pending putSecret actions", async () => {
    const userObjectId = await seedOAuthUser("workers-secret-lease-expiry");
    const accountStub = env.USER_ACCOUNT.get(env.USER_ACCOUNT.idFromString(userObjectId));

    // Store two future leases so `storeStagedSecretKey` arms the DO alarm at the earlier deadline,
    // backdate ONLY the stored expiry of the first lease, and verify `runDurableObjectAlarm` actually runs and re-arms.
    const now = Date.now();
    const firstDeadline = now + 60_000;
    const futureDeadline = now + 300_000;
    const dummyKeyBase64 = btoa("0123456789abcdef0123456789abcdef");
    await accountStub.storeStagedSecretKey("alarm-test-scope", "expired-handle", dummyKeyBase64, firstDeadline);
    await accountStub.storeStagedSecretKey("alarm-test-scope", "future-handle", dummyKeyBase64, futureDeadline);
    expect(await accountStub.listStagedSecretKeyLeasesForTest("alarm-test-scope")).toEqual([
      "stagedSecretKey:alarm-test-scope:expired-handle",
      "stagedSecretKey:alarm-test-scope:future-handle",
    ]);
    expect(await accountStub.getAlarmForTest()).toBe(firstDeadline);

    await accountStub.backdateStagedSecretKeysForTest("alarm-test-scope", now - 10_000, "expired-handle");
    expect(await runDurableObjectAlarm(accountStub)).toBe(true);
    expect(await accountStub.listStagedSecretKeyLeasesForTest("alarm-test-scope")).toEqual([
      "stagedSecretKey:alarm-test-scope:future-handle",
    ]);
    expect(await accountStub.getAlarmForTest()).toBe(futureDeadline);
    expect(await accountStub.hasOAuthConnectionForTest()).toBe(true);
    await accountStub.deleteStagedSecretKey("alarm-test-scope", "future-handle");
    expect(await accountStub.getAlarmForTest()).toBeNull();

    // End-to-end putSecret expiry: storeStagedSecretKey arms a real DO alarm, backdating leaves it armed,
    // `runDurableObjectAlarm` prunes the lease, and the follow-up putSecret retires the expired record cleanly.
    const ids = { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME };
    const staged = await hooks.stagePendingSecretForLeaseExpiryTest(userObjectId, ids);
    expect(staged.pendingKeysBeforeExpiryCount).toBe(1);
    expect(await accountStub.listStagedSecretKeyLeasesForTest()).toHaveLength(1);
    expect(await accountStub.getAlarmForTest()).toBeGreaterThan(Date.now());
    expect(await runDurableObjectAlarm(accountStub)).toBe(true);
    expect(await accountStub.listStagedSecretKeyLeasesForTest()).toEqual([]);
    expect(await accountStub.getAlarmForTest()).toBeNull();

    const followUp = await hooks.verifyFollowUpSecretAfterLeaseExpiryTest(userObjectId, ids);
    expect(followUp.freshActionKind).toBe("worker.secret.put");
    expect(followUp.pendingKeysAfterFreshStageCount).toBe(1);
    expect(followUp.pendingKeysAfterFinalRejectCount).toBe(0);
  });

  it("reads single-file JS and 0-version empty script content, projects secrets, enforces observer access, and caps upload preview size", async () => {
    const userObjectId = await seedOAuthUser("workers-content");
    const res = await hooks.runGetScriptContentAndObserverScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    const pinnedWorkerId = "worker-uuid-1234";
    const v1 = "00000001-0001-4000-8000-000000000001";
    const metaSub = `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}`;
    const legacyContentSub = `account/${ACCOUNT_ID}/worker-legacy-content/${pinnedWorkerId}`;

    const versionSub = `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/version/${v1}`;
    const versionContentSub = `account/${ACCOUNT_ID}/worker-content/${pinnedWorkerId}/version/${v1}`;
    const legacyVersionSub = `account/${ACCOUNT_ID}/worker/${pinnedWorkerId}/legacy-version/${v1}`;

    expect(res.settingsScriptName).toBe(SCRIPT_NAME);
    expect(res.settingsCompatDate).toBe("2026-01-15");
    expect(res.settingsObservabilityEnabled).toBe(true);
    expect(res.settingsLogsEnabled).toBe(false);
    expect(res.assetsOnlyLatestFormat).toBe("empty");
    expect(res.assetsOnlyLatestModules).toBe(0);
    expect(res.versionMismatchError).toContain("returned version");
    expect(res.modern500NoFallbackError).toContain("10000");
    expect(res.malformedModuleError).toContain("malformed Worker version module entry");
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
      [versionContentSub], // getScriptContent
    ]);
    expect(res.historicalIncludeParam).toBe("modules");
    expect(res.historicalContentText).toContain("new Response('v1')");
    expect(res.historicalSubresources).toEqual([[versionContentSub]]);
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
    expect(res.deniedError).toContain("Observer access denied");
    expect(res.invalidRpcError).toBeTruthy();
    expect(res.identityMismatchError).toContain("no longer matches its pinned identity");
    expect(res.identityMismatchError).not.toContain("other-secret-worker-id");
    expect(res.identityMismatchError).not.toContain("other-secret-worker-name");
    expect(res.largeUploadReturnKeys).toEqual(["scriptName", "versionId"]);
    expect(res.largeUploadDescSize).toBeLessThanOrEqual(28 * 1024);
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
    const transientId = await seedOAuthUser("obs-transient-503");
    const hooks = env.TEST_HOOKS.getByName("prod-worker-observer-verify");
    const res = await hooks.verifyWorkerObserverAccessScenario(
      ownerId,
      fullId,
      metaOnlyId,
      versionDeniedId,
      transientId,
      { accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME },
    );
    expect(res.fullResult).toEqual({
      meta: ["obs-full"],
      content: ["obs-full"],
      version: ["obs-full"],
    });
    expect(res.metaOnlyResult).toEqual({
      meta: ["obs-meta"],
      content: [],
    });
    expect(res.versionDeniedResult).toEqual({
      meta: ["obs-vdeny"],
      version: [],
      versionContent: [],
      legacyContent: [],
    });
    expect(res.transientError).toContain("Indeterminate Cloudflare observer probe error");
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

  it("refuses minting Worker Script gatekeeper if a 401 refresh narrows scopes below Workers Editor", async () => {
    const userObjectId = await seedOAuthUser("prod-mint-narrow");
    const hooks = env.TEST_HOOKS.getByName("prod-mint-narrow");
    const res = await hooks.verifyMintNarrowedScopeRefusalScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.threw).toBe(true);
    expect(res.error).toContain("Workers Editor permission");
  });

  it("fails closed in CloudflareVerifier when collaborator token refresh fails transiently", async () => {
    const id = env.USER_ACCOUNT.idFromName("prod-verifier-refresh-fail");
    await runInDurableObject(env.USER_ACCOUNT.get(id), (account, state) => {
      state.storage.kv.put("refreshToken", "refresh-expired");
      state.storage.kv.put("accessToken", { token: "stale", expires: Date.now() - 60_000 });
      state.storage.kv.put("grantedScopes", ["offline_access", "workers-observability.read"]);
      void account;
    });
    const res = await hooks.testVerifierRefreshFailure(id.toString(), [ACCOUNT_ID]);
    expect(res.threw).toBe(true);
    expect(res.error).toMatch(/Could not refresh Cloudflare credentials|refresh/i);
  });

  it("supports creatable worker-script end-to-end (createResource, pending state, applyCreation, post-bind 0-version upload)", async () => {
    const adminUser = await seedOAuthUser("create-admin");
    const otherAdminUser = await seedOAuthUser("create-other-admin");
    const editorOnlyUser = await seedOAuthUser("create-editor-only", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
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
    expect(res.queuedOnPendingMentionsDefaultCompat).toBe(true);
    expect(res.editorOnlyError).toMatch(/Workers Admin|workers-scripts:admin/i);
    expect(res.editorAdminGrantUrl).toBe(true);
    expect(JSON.parse(res.createdBodyJson)).toEqual({
      name: "brand-new-worker",
      observability: { enabled: true },
      subdomain: { enabled: false, previews_enabled: false },
    });
    expect(res.resourceUrl).toBe(
      `https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/brand-new-worker`,
    );
    expect(res.replayUrl).toBe(res.resourceUrl);
    expect(res.diffApproverError).toMatch(/another Cloudflare connection/i);
    expect(res.diffAccountError).toMatch(/already created in Cloudflare account/i);
    expect(res.boundDescUrl).toBe(res.resourceUrl);
    expect(res.uploadedOnNewWorker).toBe(true);
  });

  it("merges modern version bindings, allows chained deploy on uploadVersionAwaitDecision, and renews durable mutation leases", async () => {
    const userObjectId = await seedOAuthUser("workers-r2");
    const res = await hooks.runRound2RegressionScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.keepBindings).toContain("r2_bucket");
    expect(res.unionAutoApproved).toBe(true);
    expect(res.failClosedAuto).toBe(false);
    expect(res.chainedDeployOk.uploadTag).toBe("worker.version.upload_config");
    expect(res.chainedDeployOk.matchesProvisional).toBe(true);
    expect(res.lockEvents).toEqual(["first-start", "first-end", "second-start", "second-end"]);
  });

  it("enforces Round-3 runtime-limit carryover, opaque upload handles, pending read-back, versionless evidence, and secret inventory fail-closed", async () => {
    const adminUser = await seedOAuthUser("workers-r3-admin");
    const editorUser = await seedOAuthUser("workers-r3-editor", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const res = await hooks.runRound3RegressionScenario(adminUser, editorUser, {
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
    expect(res.deployedVersions).toEqual([
      { version_id: "00000002-0002-4000-8000-000000000002", percentage: 100 },
    ]);
    expect(res.rbReturnedHandle).toBe(true);
    expect(res.rbCardHasUuid).toBe(false);
    expect(res.rbCardHasHandle).toBe(true);
    expect(res.handlesDistinct).toBe(true);
    expect(res.crossErr).toMatch(/not an active upload/i);
    expect(res.missingIdAuto).toBe(false);
    expect(res.missingSecretsErr).toMatch(/Workers Admin permission/i);
    expect(res.unknownLatestSecretErr).toMatch(/could not verify the Worker's latest version ID/i);
    expect(res.claimedSlotErr).toMatch(/already has a pending mutation/i);
  });
});
