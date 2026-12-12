import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ALL_CLOUDFLARE_RESOURCES } from "../../src/resources.js";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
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
  ],
): Promise<string> {
  const id = env.USER_ACCOUNT.idFromName(`prod-${label}`);
  await runInDurableObject(env.USER_ACCOUNT.get(id), async (_account, state) => {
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
  });
  return id.toString();
}

describe("Production Cloudflare Gatekeeper DOs (workerd)", () => {
  it("routes all 3 resource URLs through getGatekeeperClassFor with valid types, describe, and fail-closed observer verification", async () => {
    const userObjectId = await seedOAuthUser("inspect-all");
    const res = await hooks.inspectAllProductionGatekeepers(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      workerName: WORKER_NAME,
    });

    expect(res.entries).toHaveLength(ALL_CLOUDFLARE_RESOURCES.length);
    expect(res.entries.map((e) => e.resourceId)).toEqual(ALL_CLOUDFLARE_RESOURCES.map((r) => r.id));

    for (let i = 0; i < res.entries.length; i++) {
      const entry = res.entries[i]!;
      expect(entry.describedUrl, entry.resourceId).toBe(entry.url);
      expect(entry.title.length, entry.resourceId).toBeGreaterThan(0);
      expect(entry.suggestedBindingName.length, entry.resourceId).toBeGreaterThan(0);
      expect(entry.typesLength, entry.resourceId).toBeGreaterThan(100);
      if (i >= 2) {
        expect(entry.historicalCount, entry.resourceId).toBe(0);
        expect(entry.observerAllowed, entry.resourceId).toEqual(["alice"]);
        expect(entry.observerError, entry.resourceId).toContain("HTTP 503");
      }
    }

    const autoByResource = Object.fromEntries(
      res.entries.map((e) => [e.resourceId, e.autoApprovableTags]),
    );
    expect(autoByResource).toEqual({
      "account-observability": [],
      "worker-observability": [],
      "worker-script": ["worker.version.upload"],
    });
  });

  it("starts all 3 resource configurators and lists accounts using Cloudflare OAuth", async () => {
    const userObjectId = await seedOAuthUser("configurators");
    const res = await hooks.inspectAllConfigurators(userObjectId, ACCOUNT_ID);
    expect(res.frames).toHaveLength(ALL_CLOUDFLARE_RESOURCES.length);
    expect(res.frames.map((f) => f.id)).toEqual(ALL_CLOUDFLARE_RESOURCES.map((r) => r.id));
    for (const frame of res.frames) {
      expect(frame.htmlLength, frame.id).toBeGreaterThan(200);
      expect(frame.accountsCount, frame.id).toBe(1);
    }
  });

  it("elevates Cloudflare OAuth scopes incrementally from Observability to Workers Deploy via staged commitReconnect", async () => {
    const seededOAuthUserObjectId = await seedOAuthUser("oauth-elevate", [
      "offline_access",
      "workers-observability.read",
    ]);

    const res = await hooks.runOAuthScopeElevationScenario("v1", seededOAuthUserObjectId);

    // Legacy workers-observability.read-only grant covers account observability (1),
    // while elevating to worker-script adds workers-scripts.metadata_read + edit and unlocks all 3.
    expect(res.grantedBeforeCount).toBe(1);
    expect(res.observabilityEnsureUrlBefore).toBeNull();
    expect(res.workerEnsureUrlBefore).not.toBeNull();
    expect(res.requestedScopes).toContain("workers-observability.read");
    expect(res.requestedScopes).toContain("workers-scripts.metadata_read");
    expect(res.requestedScopes).toContain("workers-scripts.edit");
    expect(res.grantedAfterCount).toBe(3);
    expect(res.workerEnsureUrlAfter).toBeNull();
  });

  it("executes Workers Deploy reads, Forge dynamic upload escalation, multipart upload, canary deploy, rollback, and redacted secrets end-to-end", async () => {
    const userObjectId = await seedOAuthUser("workers-deploy-e2e", [
      "offline_access",
      "workers-observability.read",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const res = await hooks.runWorkersDeployScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    // Read surface + canonical subresource observation
    expect(res.scriptContentFormat).toBe("multipart");
    expect(res.scriptContentModuleCount).toBe(2);
    expect(res.scriptContentTotalBytes).toBeGreaterThan(0);
    expect(res.scriptContentModules).toEqual([
      expect.objectContaining({
        filename: "index.js",
        contentType: "application/javascript+module",
        isBinary: false,
        content: 'export default { fetch() { return new Response("live"); } };',
      }),
      expect.objectContaining({
        filename: "helper.wasm",
        contentType: "application/wasm",
        sizeBytes: 4,
        isBinary: true,
      }),
    ]);
    expect(res.scriptContentModules[1]?.content).toBeUndefined();
    expect(res.scriptContentObservationDescription).toContain("2 module(s)");
    expect(res.scriptContentObservationDescription).not.toContain('new Response("live")');
    expect(res.settingsCompatibilityDate).toBe("2026-01-15");
    expect(res.settingsBindingCount).toBe(2);
    expect(res.subdomainEnabled).toBe(true);
    expect(res.subdomainPreviewsEnabled).toBe(false);
    expect(res.versionsCount).toBe(1);
    expect(res.versionDetailHandlers).toEqual(["fetch"]);
    expect(res.deploymentsCount).toBe(1);
    expect(res.readObservationSubresources.length).toBe(16);
    expect(new Set(res.readObservationSubresources)).toEqual(
      new Set([
        `account/${ACCOUNT_ID}/worker/worker-billing-1`,
        `account/${ACCOUNT_ID}/worker-content/worker-billing-1`,
      ]),
    );
    // Forge dynamic evaluator: code-only upload stays auto-approvable & preserves inherited bindings + runtime settings in multipart metadata
    expect(res.codeOnlyUploadTag).toBe("worker.version.upload");
    expect(res.codeOnlyUploadAutoApprovable).toBe(true);
    expect(res.codeOnlyUploadAwaitDecision).toBe(false);
    expect(res.uploadedMetadataKeepBindings).toEqual(
      expect.arrayContaining(["secret_text", "secret_key", "plain_text", "json", "kv_namespace"]),
    );
    expect(res.uploadedMetadataCompatibilityDate).toBe("2026-01-15");
    expect(res.uploadedMetadataCompatibilityFlags).toEqual(["nodejs_compat"]);
    expect(res.uploadedMetadataUsageModel).toBe("standard");
    expect(res.settingsRuntimeSettings).toEqual({
      limits: { cpu_ms: 50 },
      placement: { mode: "smart" },
    });
    expect(res.settingsUnmodeledLiveFields).toBeUndefined();
    expect(res.uploadedMetadataPlacement).toEqual({ mode: "smart" });
    expect(res.uploadedMetadataLimits).toEqual({ cpu_ms: 50 });
    expect(res.uploadedModuleText).toContain("new Response('v3-clear')");

    // Forge dynamic evaluator: dropping bindings or changing compatibility_date escalates to manual review
    expect(res.configChangeUploadTag).toBe("worker.version.upload_config");
    expect(res.configChangeUploadAutoApprovable).toBe(false);
    expect(res.configChangeDescription).toContain("keepBindings: false");
    expect(res.configChangeDescription).toContain("compatibility_date");

    // Explicit compatibilityFlags: [] clears flags and escalates to manual review
    expect(res.clearFlagsUploadTag).toBe("worker.version.upload_config");
    expect(res.clearFlagsUploadAutoApprovable).toBe(false);
    expect(res.clearFlagsMetadataCompatibilityFlags).toEqual([]);

    // Canary split deploy + validation (sum != 100 and 0% split)
    expect(res.invalidSplitError).toContain("sum to 100");
    expect(res.negativeSplitError).toContain("between 0 and 100");
    expect(res.smokeTestSplitAllowed).toBe(true);
    expect(res.deployAutoApprovable).toBe(false);
    expect(JSON.parse(res.deploySubmittedBody ?? "null")).toEqual({
      strategy: "percentage",
      versions: [
        { version_id: "ver-0001-existing", percentage: 80 },
        { version_id: "ver-0002-uploaded", percentage: 20 },
      ],
      annotations: { "workers/message": "20% canary rollout" },
    });

    // Rollback to 100% previous version
    expect(res.rollbackAutoApprovable).toBe(false);
    expect(JSON.parse(res.rollbackSubmittedBody ?? "null")).toEqual({
      strategy: "percentage",
      versions: [{ version_id: "ver-0001-existing", percentage: 100 }],
      annotations: { "workers/message": "revert canary" },
    });

    // Secret redaction & Forge-clamped destructive actions
    expect(res.putSecretAutoApprovable).toBe(false);
    expect(res.putSecretLeaked).toBe(false);
    expect(res.deleteSecretAutoApprovable).toBe(false);
    expect(res.deleteScriptAutoApprovable).toBe(false);
  });

  it("reads single-file JS and 0-version empty script content via getScriptContent while enforcing observer access and redacting source from observation descriptions", async () => {
    const userObjectId = await seedOAuthUser("workers-get-script-content");
    const res = await hooks.runGetScriptContentScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });

    expect(res.singleFileFormat).toBe("javascript");
    expect(res.singleFileContent).toContain("addEventListener('fetch'");
    expect(res.emptyFormat).toBe("empty");
    expect(res.emptyTotalBytes).toBe(0);
    expect(res.emptyModulesCount).toBe(0);
    expect(res.observerRejected).toBe(true);
    expect(res.observerError).toContain("Observer access denied");
    expect(res.observationLeakedSource).toBe(false);
  });

  it("fails closed in CloudflareVerifier.canAccessSubresources when collaborator token refresh fails transiently", async () => {
    const id = env.USER_ACCOUNT.idFromName("prod-verifier-refresh-fail");
    await runInDurableObject(env.USER_ACCOUNT.get(id), async (_account, state) => {
      state.storage.kv.put("refreshToken", "refresh-expired-access");
      state.storage.kv.put("accessToken", { token: "old-access", expires: Date.now() - 10_000 });
      state.storage.kv.put("grantedScopes", ["offline_access", "workers-scripts.metadata_read"]);
    });

    const res = await hooks.testVerifierRefreshFailure(id.toString(), [
      `account/${ACCOUNT_ID}/worker/${SCRIPT_NAME}`,
    ]);
    expect(res.threw).toBe(true);
    expect(res.errorMessage).toMatch(/503|token/i);
  });

  it("bounds uploadVersion approval card preview size, omits dead return fields, and enforces claimBeforeApply", async () => {
    const userObjectId = await seedOAuthUser("large-upload-claim");
    const res = await hooks.runLargeUploadAndReturnShapeCheck(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
    });
    expect(res.uploadReturnKeys).toEqual(["provisionalVersionId", "scriptName"]);
    expect(res.serializedDescBytes).toBeLessThanOrEqual(28 * 1024);
    expect(res.descriptionIsComplete).toBe(false);
    expect(res.fileFieldsCount).toBe(2);
    expect(res.verbatimFieldsCount).toBe(1);
    expect(res.hasByteSummary).toBe(true);
    expect(res.doubleApplyError).not.toBe("");
    expect(res.uploadCalls).toBe(1);
  });

  it("supports creatable worker-script end-to-end (createResource, creation configurator, pending state, applyCreation, post-bind upload & delete)", async () => {
    const adminScopes = [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ];
    const deployUserId = await seedOAuthUser("create-admin-user", adminScopes);
    const otherDeployUserId = await seedOAuthUser("create-other-admin-user", adminScopes);
    const editorOnlyUserId = await seedOAuthUser("create-editor-only-user", [
      "offline_access",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const obsOnlyUserId = await seedOAuthUser("create-obs-only-user", [
      "offline_access",
      "workers-observability.read",
    ]);
    const otherAccountId = "fedcba9876543210fedcba9876543210";
    const newScriptName = "brand-new-worker";

    const res = await hooks.runWorkerCreationScenario(
      deployUserId,
      otherDeployUserId,
      editorOnlyUserId,
      obsOnlyUserId,
      { accountId: ACCOUNT_ID, otherAccountId, scriptName: newScriptName },
    );
    expect(res.invalidNameError).toMatch(/lowercase/i);
    expect(res.unsupportedTypeError).toMatch(/Unsupported creatable/i);
    expect(res.creationConfigHtmlLength).toBeGreaterThan(100);
    expect(res.creationConfigAccountsCount).toBe(1);
    expect(res.adminUserHasAdminAccess).toBe(true);
    expect(res.editorUserHasAdminAccess).toBe(false);
    expect(res.editorElevationUrlReturned).toBe(true);
    expect(res.adminElevationNoop).toBe(true);
    expect(res.adminPublicGrantedPatterns).toEqual([
      "https://dash.cloudflare.com/:accountId/workers/services/view/:scriptName",
    ]);
    expect(res.oauthInvalidScopeHintPresent).toBe(true);
    expect(res.unsupportedCreationConfigError).toMatch(
      /Unsupported Cloudflare creation configurator/i,
    );
    expect(res.creationAutoApprovable).toBe(false);
    expect(res.creationImplementsRevert).toBe(false);
    expect(res.pendingUrl).toBe("https://dash.cloudflare.com/workers-and-pages");
    expect(res.pendingSnippet).toContain(newScriptName);
    expect(res.pendingReadError).toMatch(/has not been created yet/i);
    expect(res.pendingApplyError).toMatch(/has not been created yet/i);
    expect(res.pendingObserverAllowed).toEqual([]);
    expect(res.queuedUploadAutoApprovable).toBe(true);
    expect(res.queuedUploadMentionsPendingAccount).toBe(true);
    expect(res.missingConfigError).toMatch(/Choose a Cloudflare account/i);
    expect(res.missingScopeError).toMatch(/does not have Workers Admin permission/i);
    expect(res.editorOnlyScopeError).toMatch(
      /requires Workers Admin permission \(workers-scripts\.admin\)/i,
    );
    expect(res.conflictError).toMatch(/already exists in account/i);
    expect(res.transientCreateError).toMatch(/429|rate limit/i);
    expect(res.createApiCallCount).toBe(2);
    expect(res.maxConcurrentCreates).toBe(1);
    expect(res.createdBody).toEqual({
      name: newScriptName,
      observability: { enabled: true },
      subdomain: { enabled: false, previews_enabled: false },
    });
    expect(res.concurrentUrlsMatch).toBe(true);
    expect(res.boundResourceUrl).toBe(
      `https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/${newScriptName}`,
    );
    expect(res.idempotentRetryMatched).toBe(true);
    expect(res.differentApproverError).toMatch(/another Cloudflare connection/i);
    expect(res.differentAccountError).toMatch(/already created in Cloudflare account/i);
    expect(res.boundDescribeUrl).toBe(
      `https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/${newScriptName}`,
    );
    expect(res.zeroVersionObserverAllowed).toEqual(["obs-1"]);
    expect(res.zeroVersionSettingsOk).toBe(true);
    expect(res.zeroVersionSubdomainOk).toBe(true);
    expect(res.zeroVersionEmptyListsOk).toBe(true);
    expect(res.deleteWorkerResourceCalls).toBe(2);
    expect(res.uploadCallsAfterBind).toBe(1);
    expect(res.deleteCallsAfterBind).toBe(0);
  });

  it("preserves partial existing OAuth scopes when ensureResources expands access", async () => {
    const partialUserId = await seedOAuthUser("partial-admin-user", [
      "offline_access",
      "workers-observability.read",
      "workers-scripts.admin",
    ]);
    const res = await hooks.testEnsureResourcesPreservesPartialScopes(partialUserId, [
      "https://dash.cloudflare.com/:accountId/workers/services/view/:scriptName",
    ]);
    expect(res.reconnectUrlReturned).toBe(true);
    expect(res.reconnectScopes).toEqual(
      expect.arrayContaining([
        "offline_access",
        "workers-observability.read",
        "workers-scripts.metadata_read",
        "workers-scripts.edit",
        "workers-scripts.admin",
      ]),
    );
  });

  it("enforces HTTP connect hardening, simulates pending secrets, and caches per-Worker collaborator probes", async () => {
    const userObjectId = await seedOAuthUser("review-hardening-owner", [
      "offline_access",
      "workers-observability.read",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const collaboratorUserId = await seedOAuthUser("script-collab", [
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const metadataOnlyUserId = await seedOAuthUser("meta-only", [
      "offline_access",
      "workers-scripts.metadata_read",
    ]);
    const res = await hooks.runReviewHardeningScenario(
      userObjectId,
      collaboratorUserId,
      metadataOnlyUserId,
      ACCOUNT_ID,
      SCRIPT_NAME,
    );

    expect(res.postInitStatus).toBe(405);
    expect(res.postInitAllow).toBe("GET");
    expect(res.postOAuthStatus).toBe(405);
    expect(res.badDoidStatus).toBe(400);
    expect(res.shortNonceStatus).toBe(404);
    expect(res.providerErrorStatus).toBe(400);
    expect(res.replayedStateAfterErrorStatus).toBe(400);
    expect(res.crossUserHttpStatus).toBe(409);
    expect(res.crossUserHtmlIncludesDifferentAccount).toBe(true);
    expect(res.previewRedirectUri).toBe("https://cf-gatekeeper.acct.workers.dev/oauth");
    expect(res.previewRelayStatus).toBe(302);
    expect(res.previewRelayLocationOrigin).toBe("https://pr42-cf-gatekeeper.acct.workers.dev");
    expect(res.previewCompleteStatus).toBe(200);
    expect(res.previewExchangedRedirectUri).toBe("https://cf-gatekeeper.acct.workers.dev/oauth");

    expect(res.secretsBefore).toEqual(["EXISTING_SECRET"]);
    expect(res.secretsAfterPutSimulated).toEqual(["EXISTING_SECRET", "NEW_SECRET"]);
    expect(res.settingsBindingsAfterPutSimulated).toEqual([
      "EXISTING_SECRET:secret_text",
      "NEW_SECRET:secret_text",
    ]);
    expect(res.secretsAfterDeleteSimulated).toEqual(["NEW_SECRET"]);
    expect(res.settingsBindingsAfterDeleteSimulated).toEqual(["NEW_SECRET:secret_text"]);
    expect(res.secretsAfterPutRejected).toEqual(["EXISTING_SECRET"]);

    expect(res.allowedProbeResults).toEqual([[true], [true]]);
    expect(res.deniedProbeResults).toEqual([[false], [false]]);
    expect(res.allowedProbeCalls).toBe(1);
    expect(res.deniedProbeCalls).toBe(1);
    expect(res.probeCallsAfterInvalidate).toBe(1);
    expect(res.metadataOnlyProbeResult).toEqual([false]);
    expect(res.metadataOnlyProbeCalls).toBe(0);
  });

  it("renders concrete live state diffs, chains provisional version IDs, strands rejected deploys, and aborts on out-of-band drift", async () => {
    const userObjectId = await seedOAuthUser("gap1-state-diff-chaining");
    const res = await hooks.runGap1StateDiffAndChainingScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      zeroVersionScriptName: "brand-new-zero-version",
    });

    expect(res.uploadProvisionalId).toMatch(/^prov:ver:/);
    expect(res.uploadDiffSummary).toEqual(
      expect.arrayContaining([
        "- PROD_DB (d1)",
        "- CACHE_KV (kv_namespace)",
        "- STRIPE_SECRET_KEY (secret_text)",
        "compatibility_date: 2025-11-01 -> 2026-04-01",
      ]),
    );
    expect(res.deployMentionsProvisionalRef).toBe(true);
    expect(res.deployDiffSummary[0]).toContain(`ver-0001@100% -> ${res.uploadProvisionalId}@100%`);
    expect(res.deployBeforeUploadError).toMatch(/depends on|not applied yet/i);
    expect(res.deployedRealVersionId).toBe("ver-real-9001");

    expect(res.rejectedDeployApplyError).toMatch(/needed|rejected|providing action/i);
    expect(res.rejectedRestageError).toMatch(/rejected/i);

    expect(res.staleDriftError).toMatch(/drifted since/i);
    expect(res.driftUpstreamDeployCalls).toBe(0);

    expect(res.zeroVersionUploadProvisionalId).toMatch(/^prov:ver:/);
    expect(res.zeroVersionUploadApplied).toBe(true);
  });

  it("chains multi-step Code Mode mutations with read-after-write simulation, per-version getScriptContent, explicit bindings, setSubdomain, and 0-version Worker upload->deploy->subdomain", async () => {
    const userObjectId = await seedOAuthUser("sim-and-greenfield", [
      "offline_access",
      "workers-observability.read",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const res = await hooks.runSimulationAndGreenfieldLifecycleScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: SCRIPT_NAME,
      greenfieldScriptName: "greenfield-zero-ver",
    });

    expect(res.historicalVersionContent).toContain("historical-v1");
    expect(res.stagedActiveContent).toContain("staged-v2");
    expect(res.stagedProvisionalContent).toContain("staged-v2");
    expect(res.echoedUploadActionKind).toBe("worker.version.upload:true");
    expect(res.echoedStagedVersionNumber).toBe(2);
    expect(res.echoedStagedVersionBindingNames).toEqual(
      expect.arrayContaining(["OLD_KV", "API_SECRET"]),
    );
    expect(res.rejectedProvisionalInspectError).toContain("was rejected before applying");
    expect(res.rejectedProvisionalInspectError).not.toContain("rejected: ");
    expect(res.stagedVersionsHasProvisional).toBe(true);
    expect(res.stagedVersionNumber).toBe(2);
    expect(res.stagedVersionMessage).toBe("canary v2");
    expect(res.stagedVersionTag).toBe("v2-canary");
    expect(res.stagedVersionAlias).toBe("canary");
    expect(res.stagedVersionCpuMs).toBe(75);
    expect(res.stagedVersionBindingNames).toEqual(expect.arrayContaining(["STAGE_ENV", "NEW_KV"]));
    expect(res.stagedVersionBindingNames).not.toContain("OLD_KV");
    expect(res.stagedPromotedCompatDate).toBe("2026-04-01");
    expect(res.stagedPromotedBindingNames).toEqual(
      expect.arrayContaining(["STAGE_ENV", "NEW_KV", "API_SECRET"]),
    );
    expect(res.stagedPromotedBindingNames).not.toContain("OLD_KV");
    expect(res.stagedDeploymentsHasProvisional).toBe(true);
    expect(res.stagedSubdomainEnabled).toBe(true);
    expect(res.stagedSubdomainPreviewsEnabled).toBe(true);
    expect(res.stagedSubdomainUrl).toBe(`https://${SCRIPT_NAME}.acct.workers.dev`);
    expect(res.simulatedDeletedEmpty).toBe(true);
    expect(res.simulatedDeletedVersionsCount).toBe(0);
    expect(res.simulatedDeletedDeploymentsCount).toBe(0);
    expect(res.simulatedDeletedSubdomainEnabled).toBe(false);

    expect(res.greenfieldInitialZeroStateOk).toBe(true);
    expect(res.greenfieldUploadedViaWorkersEndpoint).toBe(true);
    expect(res.greenfieldPostUploadContent).toContain("greenfield-live");
    expect(res.greenfieldDeployedRealVersionId).toBe("ver-gf-real-1");
    expect(res.greenfieldSubdomainEnabled).toBe(true);
    expect(res.greenfieldOutOfOrderUploadApplied).toBe(true);
    expect(res.greenfieldSecondUploadDiffSummary).toContain("~ module index.js");
    expect(res.greenfieldSecondUploadDiffSummary).not.toContain("+ module index.js");
  });

  it("reads undeployed latest version in getScriptContent, omits unprovided handlers, and avoids post-submit subdomain GET (#1399.6, #1399.12, #1399.13)", async () => {
    const userObjectId = await seedOAuthUser("wave2-worker-regressions");
    const res = await hooks.runWave2WorkerRegressionsScenario(userObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: "wave2-undeployed-worker",
    });

    expect(res.undeployedLatestContent).toContain("undeployed-latest-v1");
    expect(res.noHandlersDetailHandlers).toBeUndefined();
    expect(res.scheduledDetailHandlers).toEqual(["scheduled"]);
    expect(res.setSubdomainResultEnabled).toBe(true);
    expect(res.subdomainGetCount).toBe(1);
  });

  it("enforces content-read auth, implicit previews_enabled, secret/plain_text collisions, await-decision upload delivery, and pre-staging Workers Admin checks (#1399.1, #1399.3, #1399.6, #1399.10, #1399.11)", async () => {
    const adminUserObjectId = await seedOAuthUser("wave3-admin-user", [
      "offline_access",
      "workers-observability.read",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const editorOnlyUserObjectId = await seedOAuthUser("wave3-editor-only-user", [
      "offline_access",
      "workers-observability.read",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
    ]);
    const res = await hooks.runWave3WorkerRegressionsScenario(
      adminUserObjectId,
      editorOnlyUserObjectId,
      {
        accountId: ACCOUNT_ID,
        scriptName: "wave3-regressions-worker",
      },
    );

    // #1399.1
    expect(res.metadataOnlySettingsOk).toBe(true);
    expect(res.metadataOnlyGetVersionError).toMatch(/Content read denied/i);
    expect(res.metadataOnlyDeployError).toMatch(/Content read denied/i);
    expect(res.metadataOnlyRollbackError).toMatch(/Content read denied/i);
    expect(res.metadataOnlyPendingDeploySettingsError).toMatch(/Content read denied/i);

    // #1399.3
    expect(res.setSubdomainPostBody).toEqual({ enabled: true, previews_enabled: true });
    expect(res.setSubdomainCardIncludesPreviews).toBe(true);
    expect(res.setSubdomainCardIncludesLatestVersion).toBe(true);

    // #1399.6
    expect(res.putSecretCollisionError).toMatch(/non-secret binding of type "plain_text"/i);
    expect(res.putSecretCollisionSubmitted).toBe(false);

    // #1399.10
    expect(res.previewUploadAwaitDecision).toBe(true);
    expect(res.previewUploadAutoApprovable).toBe(false);
    expect(res.noPreviewUploadAwaitDecision).toBeUndefined();
    expect(res.noPreviewUploadAutoApprovable).toBe(true);

    // #1399.11
    expect(res.editorPutSecretError).toMatch(
      /Workers Admin permission \(workers-scripts\.admin\)/i,
    );
    expect(res.editorDeleteSecretError).toMatch(
      /Workers Admin permission \(workers-scripts\.admin\)/i,
    );
    expect(res.editorDeleteScriptError).toMatch(
      /Workers Admin permission \(workers-scripts\.admin\)/i,
    );
    expect(res.editorSubmittedCount).toBe(0);
  });

  it("enforces pre-creation drift baseline, resolved-provisional deploy projection, pending listSecrets content-read auth, and secret deploy guards (#1399.2, #1399.3, #1399.7, #1399.8)", async () => {
    const adminUserObjectId = await seedOAuthUser("wave4-admin-user", [
      "offline_access",
      "workers-observability.read",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const res = await hooks.runWave4WorkerRegressionsScenario(adminUserObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: "wave4-regressions-worker",
      creatableScriptName: "wave4-created-worker",
    });

    // #1399.2: Pre-creation queued upload applies against post-creation baseline and rejects out-of-band drift.
    expect(res.preCreateUploadAppliedOk).toBe(true);
    expect(res.preCreateDriftedUploadError).toMatch(/drifted since the approval card was generated/i);

    // #1399.3: deployVersion with an already-resolved provisional ID still fetches and projects targetVersionConfig.
    expect(res.resolvedProvisionalDeployProjectedBinding).toBe(true);
    expect(res.resolvedProvisionalDeployProjectedSecret).toBe(true);

    // #1399.7: listSecrets with a pending deploy targeting historical version config requires content-read auth.
    expect(res.metadataOnlyPendingDeployListSecretsError).toMatch(/Content read denied/i);

    // #1399.8: putSecret/deleteSecret reject 0%, canary split, and non-latest 100%, then apply cleanly on 100% latest.
    expect(res.putSecretZeroDeployError).toMatch(/no active deployment exists/i);
    expect(res.putSecretCanaryError).toMatch(/staged\/gradual deployment split is active/i);
    expect(res.putSecretStaleLatestError).toMatch(/not the active 100% deployment/i);
    expect(res.deleteSecretStaleLatestError).toMatch(/not the active 100% deployment/i);
    expect(res.putSecretLatest100AppliedOk).toBe(true);
    expect(res.putSecretSentText).toBe("secret-val-4");
  });

  it("enforces out-of-band latest version diffing, concurrent putSecret KV retention, resolved-provisional pending deploy projection, and disabled subdomain previews", async () => {
    const adminUserObjectId = await seedOAuthUser("adv-admin-user", [
      "offline_access",
      "workers-observability.read",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const res = await hooks.runAdversarialWorkerRegressionsScenario(adminUserObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: "adv-regressions-worker",
    });

    expect(res.outOfBandCompatDiffEscalated).toBe(true);
    expect(res.outOfBandUnreadableStagingError).toMatch(/cannot resolve metadata/i);
    expect(res.concurrentSecretsSent).toEqual({
      CONC_SEC_A: "secret-alpha",
      CONC_SEC_B: "secret-beta",
    });
    expect(res.pendingProvDeployProjectedBinding).toBe(true);
    expect(res.pendingProvDeployProjectedCompatDate).toBe("2026-05-01");
    expect(res.metaOnlyPendingProvDeploySettingsError).toMatch(/Content read denied/i);
    expect(res.metaOnlyPendingProvDeploySecretsError).toMatch(/Content read denied/i);
    expect(res.disableSubdomainReturnedPreviewsEnabled).toBe(false);
    expect(res.disableSubdomainReadPreviewsEnabled).toBe(false);
  });

  it("enforces Wave 5 Worker security and simulation invariants (#1399.1 - #1399.9)", async () => {
    const adminUserObjectId = await seedOAuthUser("wave5-admin-user", [
      "offline_access",
      "workers-observability.read",
      "workers-scripts.metadata_read",
      "workers-scripts.edit",
      "workers-scripts.admin",
    ]);
    const res = await hooks.runWave5WorkerRegressionsScenario(adminUserObjectId, {
      accountId: ACCOUNT_ID,
      scriptName: "wave5-regressions-worker",
      zeroVersionScriptName: "wave5-zero-version-worker",
    });

    // #1399.1: Metadata-only observer rejected before disclosing undeployed version config, allowed when sole deployed.
    expect(res.metaOnlyOobUploadError).toMatch(/Content read denied/i);
    expect(res.metaOnlySoleDeployedUploadOk).toBe(true);

    // #1399.2 & #1399.6: Inherited compatibility_flags clear and LIVE_KV removal escalate code-only uploadVersion.
    expect(res.inheritedFlagsClearEscalated).toBe(true);
    expect(res.inheritedFlagsClearReason).toContain("clears compatibility_flags");
    expect(res.inheritedBindingDropEscalated).toBe(true);
    expect(res.inheritedBindingDropSummary).toContain("LIVE_KV");

    // #1399.3: Staged uploadVersion(drop plain_text) -> deployVersion -> putSecret(same name) succeeds end-to-end.
    expect(res.plainToSecretChainStagedOk).toBe(true);
    expect(res.plainToSecretChainAppliedOk).toBe(true);

    // #1399.4: Staged uploadVersion projection carries compatibilityDate and limits into getVersion(provId).
    expect(res.stagedGetVersionCompatDate).toBe("2026-06-15");
    expect(res.stagedGetVersionLimitsCpuMs).toBe(42);
    expect(res.empty204Format).toBe("empty");
    expect(res.empty204TotalBytes).toBe(0);
    expect(res.empty204MetaOnlyError).toMatch(/Content read denied/i);

    // #1399.7: Pre-upload setSubdomain card fails stale-diff fence after first upload creates ver-zero-first-w5.
    expect(res.preUploadSubdomainDriftedError).toMatch(/drifted since the approval card was generated/i);

    // #1399.8: deleteSecret removes secret_key binding cleanly.
    expect(res.deleteSecretKeyAppliedOk).toBe(true);

    // #1399.9: Pending putSecret appears in listDeployments() and chains cleanly into canary deployVersion.
    expect(res.putSecretStagedDeploymentId).toMatch(/^prov:ver:/);
    expect(res.putSecretCanaryAppliedOk).toBe(true);
    expect(res.putSecretCanarySentVersionId).toMatch(/^ver-w5-sec-/);
  });
});
