import { ADMIN_ACCESS_ERROR_CODES, ADMIN_CONNECTION_ID, UNRESOLVED_GATEKEEPER_TARGET, AdminApi, AdminAuditPage, AdminAuditQuery, AdminAuditStats, AdminAuditStatsQuery, AdminFormat, AdminFormatPatch, AdminInspectOptions, AdminModel, AdminResourceVendor, AdminSettingChange, AdminSettingMethod, AdminSettingsView, AdminUserPage, AdminUserQuery, AdminUserView, AdminVia, AdminWorkspaceAccess, AdminWorkspaceInspectOptions, AdminWorkspacePage, AdminWorkspaceQuery, AdminWorkspaceView, AdminWriteAction, AdminWriteArgs, AiModelConfig, AiModelProvider, AmbientGatekeeperMode, BannerColor, BlueprintPublicInfo, DeploymentUpdateStatus, GatewayModel, GatewayModelLevelTest, GatewayModelMode, GatewayModelSettings, GatewayModelTest, MAX_ADMIN_AUDIT_RETENTION_DAYS, MAX_ANNOUNCEMENT_LENGTH, MAX_INSTANCE_INSTRUCTIONS_LENGTH, MAX_SITE_NAME_LENGTH, MAX_UPDATE_CHECK_INTERVAL_MINUTES, MAX_UPDATE_HOURS, ReasoningLevel, SUGGESTED_MODELS, createAdminAccessError, getAdminAccessErrorCode, getAdminGrantErrorCode, isAdminWorkspaceAccess, isAmbientGatekeeperMode, isBannerColor, isHexColor, ADMIN_CONTENT_REQUEST_LIFETIME_SECONDS, ADMIN_GRANT_ERROR_CODES, AdminContentRequest, AdminGrantMethod, MAX_ADMIN_AUDIT_ARG_LENGTH, MAX_PENDING_CONTENT_REQUESTS, createAdminGrantError, ADMIN_LIST_MAX_LIMIT, AdminContentRequestQuery, AdminFeedbackReport, AdminFeedbackReportPage, AdminFeedbackReportQuery, FeedbackReportEntry, FeedbackReportPriority, FeedbackReportStatus, MAX_FEEDBACK_REPORT_RETENTION_DAYS, AiChatAuthorInfo, FeedbackReportClaimOptions, NamedUser, AdminAgentOrigin, FEEDBACK_REPORT_ERROR_CODES, createFeedbackReportError } from '@gadgets/workshop-shared/api';
import { GatekeeperVendor, getResourceTypeId, findResourceType } from '@gadgets/workshop-shared/gatekeeper';
import { DurableObject } from 'cloudflare:workers';
import { RpcTarget, type RpcStub } from 'capnweb';
import { validateRpc } from 'capnweb-validate';
import { createWorkshopLogger } from "./observability";
import { isDoResetError, retryOnDoReset } from "./do-retry.js";
import { sanitizeBlueprintOutput } from './blueprint-archive.js';
import { ADMIN_CONFIG_KEY, FEATURED_BLUEPRINTS_KEY, isReservedBlueprintKey, parseBlueprintKvRecord, readBlueprintKvRecord, serializeFeaturedBlueprints } from './storage-schema/blueprints-kv.js';
import { MAX_AGENT_HINT, MAX_ALLOWED_MODELS, adminConfigSeed, assertPermutation, changesModelSettings, defaultOutputFormatId, diffAdminConfig, effectiveAdminConfig, isAllowedModelName, isUpdateCheckInterval, isUpdateHours, listPromotedFormats, parseRestrictedWebFetchHosts, reorderFormats, sanitizeAddedModel, sanitizeModelSettings, sanitizeOutputOverrides, serializeAdminConfig, isResourceDisabled, unresolvedResourceRestrictions, adminConnectionEnabled } from './admin-config.js';
import { makeAdminSettingsStorage, type AdminConfig, type AdminSettingsStorage, type FormatCuration } from './storage-schema/admin-settings-storage.js';
import { getModelTokenLimits } from './agent-compaction.js';
import { AUTO_ROUTER_PROVIDER_NAMES, AiGatewayConfig, GatewayModels, assertGatewayProvider, gatewayModelConfig, gatewayRunConfig, getAiGatewayConfig, isCatalogModel } from './ai-gateway.js';
import { AgentTurnError, completeText } from './ai-invoke.js';
import { gatewayBuiltInReasoning, gatewayReasoningLevels, getModel, isRuntimeModel } from './ai-models.js';
import { SITE_LOGO_R2_KEY, siteLogoImage, validateSiteLogo } from './site-logo.js';
import { ambientGatekeeperMode, DEFAULT_AMBIENT_GATEKEEPER_MODE } from './provisioning-policy.js';
import { buildGatekeeperVendorMap } from './auth/auth-vendors.js';
import { UserDurableObject } from './user.js';
import type { UserDirectoryDurableObject } from './user-directory.js';
import type { AdminAuditDurableObject } from './admin-audit.js';
import type { OverseerDurableObject } from './overseer.js';
import type { FeedbackReportsDurableObject } from './feedback-reports.js';
import { type AdminSettingActor, type AdminWorkspaceViewTerms, adminAccessPolicy, adminAuditStatsDays, adminListLimit, adminSettingChange, adminViewLifetimeMs, adminWorkspaceWritesEnabled, feedbackReportsEnabled, lowerAdminWorkspaceAccess, maxAdminWorkspaceAccess, minAdminAuditRetentionDays, redactAdminAuditArgs, validateAdminAccessReason, type AdminGrantActor, auditOwnerId, cutAdminAuditText, minFeedbackReportRetentionDays, namedUser, type AdminCaller, adminAgentOf } from './admin-access.js';
import { isDeploymentAdmin, isSuperAdmin } from './auth/config.js';
import { bundledBlueprintsManifestVersion, installBundledBlueprints } from './bundled-blueprints.js';
import { BUNDLED_BLUEPRINTS } from './generated/bundled-blueprints.js';
import { type DeployServiceInstall, NO_ANSWER, type VersionAnswer, deployServiceInstall, deploymentUpdateStatus, fetchLatestRelease, updateCheckDue } from './deployment-updates.js';

const logger = createWorkshopLogger("workshop.admin.settings");

// How long a gatekeeper has to report its version tag (Workers RPC has no timeout of its own), and
// how long a gatekeeper's answer is served before it is asked again.
const VERSION_TAG_TIMEOUT_MS = 2_000;
const VERSION_TAGS_TTL_MS = 60_000;

// The entries of a record keyed by model ID (a model's mode, or its settings) other than
// `modelId`'s. Callers rebuild the record with Object.fromEntries, which defines own properties:
// assigning into a copy would lose the entry of a model whose ID is "__proto__".
function entriesWithout<T>(record: Record<string, T>, modelId: string): [string, T][] {
  return Object.entries(record).filter(([id]) => id !== modelId);
}

// The compaction budget a gateway model has while its settings give none, and the largest one
// they may give it: the room its window leaves for a prompt.
function compactionBudgetRange(model: AdminModel): { builtIn: number, max: number } {
  let config = gatewayModelConfig(model);
  return {
    builtIn: getModelTokenLimits(config).inputBudget,
    // A budget is capped at that room, so an unbounded one reads it back.
    max: getModelTokenLimits({ ...config, compactionInputBudget: Infinity }).inputBudget,
  };
}

// The model that `model`, a description of one, becomes once added: enabled, with nothing set
// for it.
function addedModel(model: GatewayModel): AdminModel {
  return { ...model, mode: "enabled", defaultMode: "enabled", added: true };
}

// `hours`, if an admin may set the update notice's `setting` to it.
function updateHours(setting: string, hours: number): number {
  if (!isUpdateHours(hours)) {
    throw new Error(`The ${setting} must be a whole number of hours from 0 to ${MAX_UPDATE_HOURS}.`);
  }
  return hours;
}

// One of the tests an admin runs through the gateway: the event and the message of its log line,
// the response cap of its request (the model's own, where that is lower), whether the request
// asks for what an agent's turn would (see completeText), and how long the model has to answer.
type GatewayTest = {
  event: string, logged: string, maxTokens: number, thinking: boolean, timeoutMs: number,
};
const PROVIDER_TEST: GatewayTest = {
  event: "gateway.provider.test", logged: "tested an AI Gateway provider",
  maxTokens: 16, thinking: false, timeoutMs: 15_000,
};
const MODEL_TEST: GatewayTest = {
  event: "gateway.model.test", logged: "tested an AI Gateway model",
  maxTokens: 2048, thinking: true, timeoutMs: 30_000,
};

// What a failed test tells the admin: the provider's or the gateway's own words with the
// deployment's gateway token cut out, should they repeat it, on one line and cut short.
function testFailureMessage(text: string, apiToken: string | undefined): string {
  if (apiToken) text = text.replaceAll(apiToken, "[redacted]");
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}

// Throws `notAdmin` unless `admin` is a deployment admin in `env`. AdminApiImpl asks it of the
// session Worker's environment before it calls AdminSettings, which asks it again of its own: a
// session can outlive the config its Worker started with.
function requireAdmin(env: Cloudflare.Env, admin: string): void {
  if (!isDeploymentAdmin(env, admin)) {
    throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.notAdmin);
  }
}

// How long a content access request stays stored, and readable, after it is resolved.
const RESOLVED_CONTENT_REQUEST_KEPT_MS = 24 * 60 * 60 * 1000;

// How long an approved content access request waits for its workspace's grant: far longer than
// giving one takes. A request still waiting then is failed, its outcome unknown.
const CONTENT_REQUEST_SETTLE_MS = 15 * 60 * 1000;

// What such a request fails with.
const GRANT_ANSWER_LOST =
    "The workspace's answer never arrived, so whether it gave the grant is unknown.";

// Whether an approved request still waits for its workspace's answer: the grant it gave, or what
// came of the transfer.
const awaitsWorkspace = (request: AdminContentRequest) => request.state === "approved" &&
    request.grantId === undefined && request.transfer?.completed === undefined;

// What the workspace answered to an approval: the grant it gave, whether it changed hands, or why
// it did neither.
type ApprovalAnswer = { grantId: string } | { completed: boolean } | { error: string };

/**
 * Deployment-wide admin settings singleton.
 *
 * This durable object is always addressed as `getByName("")`. It contains settings that only
 * admins may modify. Settings modified through this DO are published to KV so that user requests
 * do not have to access the AdminSettings DO directly (which they could otherwise overload), but
 * having a singleton DO writing to KV avoids race conditions when updating KV.
 */
export class AdminSettings extends DurableObject<Cloudflare.Env> {
  private storage: AdminSettingsStorage;
  private users: DurableObjectNamespace<UserDurableObject>;
  // The deployment-wide admin audit log, where every admin's change is recorded before it is made.
  private audits: DurableObjectNamespace<AdminAuditDurableObject>;
  // Every bound gatekeeper, keyed by vendor id. Deployment-global (from env bindings), so admin
  // resource listing needs no user context.
  private vendors: Map<string, Service<GatekeeperVendor>>;
  // Every config setter writes the same authoritative singleton and KV mirror. Serialize the full
  // read/modify/write operation so external KV I/O cannot let concurrent setters lose updates.
  private adminConfigMutationTail = Promise.resolve();
  // R2 and config are separate stores. Serialize logo changes so reset/upload operations cannot
  // interleave while switching whether the fixed public object is enabled.
  private siteLogoMutationTail = Promise.resolve();
  // Featuring reads the owner DO's bit to decide what to record, then writes it. Serialize the
  // read/record/write so a concurrent call can never act on a bit another has since changed, which
  // would make its change unrecorded.
  private featuredMutationTail = Promise.resolve();
  // Every transition of a content access request reads the request, may record the step in the
  // audit log, which awaits, and then stores the new state. Serialize them, so that two never
  // interleave across that await: a denial racing an approval would otherwise leave one request
  // both denied and granted.
  private contentRequestTail = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);

    this.storage = makeAdminSettingsStorage(ctx.storage);
    this.users = this.ctx.exports.UserDurableObject;
    this.audits = this.ctx.exports.AdminAuditDurableObject;
    this.vendors = buildGatekeeperVendorMap(env);
  }

  /**
   * Install the bundled blueprints bundled with this deployment, if that hasn't already happened
   * for this exact manifest. Idempotent and cheap: an up-to-date deployment does one string
   * comparison and returns.
   *
   * Written straight into the featured mirror rather than through setBlueprintFeatured(), whose
   * authoritative bit lives in the publishing user's DO -- these have no owning user.
   *
   * Callers are coalesced onto one run, or two isolates racing on a fresh deployment both promote
   * the same blueprints, and a duplicated id makes setFormatOrder() reject every reordering.
   */
  ensureBundledBlueprintsInstalled(): Promise<boolean> {
    return this.#installInFlight ??= this.#installBundledBlueprints()
        .finally(() => { this.#installInFlight = undefined; });
  }

  #installInFlight?: Promise<boolean>;

  // Resolves true once every bundled blueprint is live. A partial install resolves false rather
  // than throwing: the caller has nothing to handle, but it does need to know to ask again.
  async #installBundledBlueprints(): Promise<boolean> {
    let complete = true;
    let manifestVersion = bundledBlueprintsManifestVersion();
    if (this.storage.installedFormatBlueprints.get() !== manifestVersion) {
      let installed = await installBundledBlueprints(this.env);

      if (installed.length > 0) {
        for (let publicInfo of installed) {
          this.storage.featuredBlueprints.put(publicInfo);
        }
        await this.#writeFeaturedSnapshot();
      }

      // Stamped only once the whole manifest is live, so a crash or a single bad archive retries
      // next time. Recording a partial install as complete would strand the entries that failed
      // until the manifest happened to change again.
      complete = installed.length === BUNDLED_BLUEPRINTS.length;
      if (complete) {
        this.storage.installedFormatBlueprints.put(manifestVersion);
      }
      logger.info("installed bundled blueprints", {
        event: "formats.install.complete",
        size: installed.length,
        failureCount: BUNDLED_BLUEPRINTS.length - installed.length,
      });
    }

    // Promotion is checked on every run, not just after an install, so a deployment that installed
    // before curation existed still ends up offering its bundled formats.
    await this.#promoteBundledFormats();
    return complete;
  }

  // Offer each bundled blueprint as a standard format, once ever. A separate one-shot decision per
  // blueprint: re-deriving the list from the manifest would undo an admin's removal on every
  // startup, and reinstalling an updated archive must refresh the blueprint without resetting how
  // the deployment has chosen to offer it.
  //
  // The converse isn't handled: a blueprint dropped from the bundle, or given a new blueprintId,
  // leaves its record and its promotion behind for an admin to remove by hand. Withdrawing them
  // would mean tracking which promotions this installer made, which is worth doing before the
  // bundled set ever changes.
  async #promoteBundledFormats(): Promise<void> {
    let promoted = new Set(this.storage.promotedFormatBlueprints.get());
    let pending = BUNDLED_BLUEPRINTS.filter(entry => !promoted.has(entry.blueprintId));
    if (pending.length === 0) return;

    // Always write, even when every pending format is already in DO storage. That is the retry
    // state after a prior KV mirror failure; stamping promotion without writing would strand the
    // hot-path mirror on its old config forever. Offering the formats its release bundles is the
    // deployment's own write, not an admin's, so it is not recorded. The additions are worked out
    // from `current`, so an admin's change that lands while this waits is kept.
    await this.#mutateAdminConfig(null, current => {
      let known = new Set(current.formats.map(f => f.blueprintId));
      let added = pending
          .filter(entry => !known.has(entry.blueprintId))
          .map(entry => ({blueprintId: entry.blueprintId, enabled: true}));
      return {...current, formats: [...current.formats, ...added]};
    });

    for (let entry of pending) promoted.add(entry.blueprintId);
    this.storage.promotedFormatBlueprints.put([...promoted]);
  }

  async #writeFeaturedSnapshot(): Promise<void> {
    let featured = [...this.storage.featuredBlueprints.list()];
    await this.env.BLUEPRINTS.put(FEATURED_BLUEPRINTS_KEY, serializeFeaturedBlueprints(featured));
  }

  // Reconcile the mirrored featured list to match the authoritative bit stored in the owner
  // User DO, while also refreshing stale metadata snapshots for featured entries.
  async #syncFeaturedMirror(publicInfo: BlueprintPublicInfo, featured: boolean): Promise<void> {
    let existing = this.storage.featuredBlueprints.get(publicInfo.id);
    let changed = false;

    if (!featured) {
      if (existing) {
        this.storage.featuredBlueprints.delete(publicInfo.id);
        changed = true;
      }
    } else if (
      !existing ||
      existing.metadata.version !== publicInfo.metadata.version ||
      existing.metadata.lastUpdated.valueOf() !== publicInfo.metadata.lastUpdated.valueOf()
    ) {
      this.storage.featuredBlueprints.put(publicInfo);
      changed = true;
    }

    if (changed) {
      await this.#writeFeaturedSnapshot();
    }
  }

  async #getOwnerBlueprint(blueprintId: string): Promise<{
    // Absent for a blueprint with no owning user, in which case `featureable` is false.
    owner: DurableObjectStub<UserDurableObject> | undefined;
    publicInfo: BlueprintPublicInfo;
    featureable: boolean;
  }> {
    if (isReservedBlueprintKey(blueprintId)) {
      throw new Error('Blueprint not found.');
    }

    let raw = await this.env.BLUEPRINTS.get(blueprintId);
    if (!raw) {
      throw new Error('Blueprint not found.');
    }

    let kvRecord = parseBlueprintKvRecord(raw);

    return {
      owner: kvRecord.ownerId
          ? this.users.get(this.users.idFromString(kvRecord.ownerId))
          : undefined,
      publicInfo: {
        id: blueprintId,
        metadata: kvRecord.metadata,
      },
      // A deployment-installed blueprint (see bundled-blueprints.ts) has no owning User DO to hold
      // the authoritative featured bit, so the owner-anchored toggle doesn't apply -- the same
      // answer as an uploaded blueprint. It reaches users through the deployment's curation.
      featureable: !!kvRecord.gadgetId && !!kvRecord.ownerId,
    };
  }

  async isBlueprintFeatured(blueprintId: string): Promise<boolean | null> {
    let { owner, publicInfo, featureable } = await this.#getOwnerBlueprint(blueprintId);
    if (!featureable || !owner) {
      return null;
    }

    let featured = await owner.isBlueprintFeatured(blueprintId);
    if (featured === null) {
      return null;
    }

    // Heal partial failures before answering so admin reads never observe disagreement.
    await this.#syncFeaturedMirror(publicInfo, featured);
    return featured;
  }

  async setBlueprintFeatured(blueprintId: string, featured: boolean, actor: AdminSettingActor)
      : Promise<void> {
    let { owner, publicInfo, featureable } = await this.#getOwnerBlueprint(blueprintId);
    if (!featureable || !owner) {
      throw new Error('Blueprint not featureable.');
    }

    let previous = this.featuredMutationTail;
    let { promise, resolve: release } = Promise.withResolvers<void>();
    this.featuredMutationTail = promise;
    await previous;
    try {
      // The authoritative bit lives in the owner's DO, outside AdminConfig, so the change is
      // recorded here rather than by #mutateAdminConfig().
      let change = adminSettingChange("featured", blueprintId,
          (await owner.isBlueprintFeatured(blueprintId)) ?? false, featured);
      if (change) await this.#recordSetting(actor, [change], await this.committedAdminConfig());
      await owner.setBlueprintFeatured(blueprintId, featured);
      await this.#syncFeaturedMirror(publicInfo, featured);
    } finally {
      release();
    }
  }

  async syncFeaturedBlueprint(publicInfo: BlueprintPublicInfo): Promise<void> {
    // Overseer propagation calls this after blueprint updates so the mirror keeps up with the
    // latest published metadata, but only while the owner-side featured bit stays enabled.
    await this.#syncFeaturedMirror(publicInfo, true);
  }

  async deleteFeaturedBlueprint(blueprintId: string): Promise<void> {
    if (this.storage.featuredBlueprints.get(blueprintId)) {
      this.storage.featuredBlueprints.delete(blueprintId);
      await this.#writeFeaturedSnapshot();
    }
  }

  // --- Deployment updates ---

  /**
   * Whether a newer release is available, or null, with no request made, unless the deploy flow
   * installed this deployment. Answered from the last update check for the running release, made
   * again when updateCheckDue() says so while automatic checks are on.
   */
  async getUpdateStatus(): Promise<DeploymentUpdateStatus | null> {
    let install = deployServiceInstall(this.env);
    if (!install) return null;
    let config = this.#config();
    if (config.updateChecksEnabled && updateCheckDue(this.storage.updateCheck.get(),
                                                     install.releaseId,
                                                     config.updateCheckIntervalMinutes, Date.now())) {
      await this.#checkForUpdate(install);
    }
    return this.#updateStatus(install);
  }

  /**
   * Check for a newer release now, whatever the settings and the last check, and return the
   * status it produces, or null, with no request made, unless the deploy flow installed this
   * deployment. Throws when the check fails, without saying why: the failure is logged.
   */
  async checkForUpdates(): Promise<DeploymentUpdateStatus | null> {
    let install = deployServiceInstall(this.env);
    if (!install) return null;
    if (!await this.#checkForUpdate(install)) throw new Error("The update check failed.");
    return this.#updateStatus(install);
  }

  /** Set whether the deployment checks for a newer release by itself. */
  async setUpdateChecksEnabled(enabled: boolean, actor: AdminSettingActor): Promise<void> {
    await this.updateAdminConfig({ updateChecksEnabled: enabled }, actor);
  }

  /** Set how many minutes a successful update check is relied on before the deployment asks again. */
  async setUpdateCheckIntervalMinutes(minutes: number, actor: AdminSettingActor): Promise<void> {
    if (!isUpdateCheckInterval(minutes)) {
      throw new Error("The check interval must be a whole number of minutes from 1 to " +
          `${MAX_UPDATE_CHECK_INTERVAL_MINUTES}.`);
    }
    await this.updateAdminConfig({ updateCheckIntervalMinutes: minutes }, actor);
  }

  /** Set how many hours a newer release must have been available before admins are notified. */
  async setUpdateMinimumAgeHours(hours: number, actor: AdminSettingActor): Promise<void> {
    await this.updateAdminConfig(
        { updateMinimumAgeHours: updateHours("minimum age", hours) }, actor);
  }

  /** Set how many hours a dismissed update notice stays hidden in the browser that dismissed it. */
  async setUpdateNoticeSnoozeHours(hours: number, actor: AdminSettingActor): Promise<void> {
    await this.updateAdminConfig(
        { updateNoticeSnoozeHours: updateHours("notice snooze", hours) }, actor);
  }

  /** Record the version tag the router reported ("" for none); see ROUTER_VERSION_HEADER. */
  async recordRouterTag(tag: string): Promise<void> {
    if (this.storage.routerVersionTag.get() !== tag) this.storage.routerVersionTag.put(tag);
  }

  async #updateStatus(install: DeployServiceInstall): Promise<DeploymentUpdateStatus> {
    let gatekeepers = await this.#gatekeeperVersionTags();
    let versions = new Map<string, VersionAnswer>([
      ["backend", this.env.CF_VERSION_METADATA?.tag],
      ["router", this.storage.routerVersionTag.get() ?? NO_ANSWER],
      ...gatekeepers,
    ]);
    return deploymentUpdateStatus(install, this.#config(), this.storage.updateCheck.get(),
        versions, Date.now());
  }

  // What each bound gatekeeper answered when asked for its version tag, by install slug.
  // Concurrent callers share each question. An answer is served for VERSION_TAGS_TTL_MS; a
  // gatekeeper that did not answer is asked again by the next call, and only it.
  #gatekeeperVersionTags(): Promise<[string, VersionAnswer][]> {
    let now = Date.now();
    return Promise.all([...this.vendors].map(
        async ([id, vendor]): Promise<[string, VersionAnswer]> => {
      let cached = this.#versionTags.get(id);
      if (!cached || cached.expires <= now) {
        let entry = { expires: now + VERSION_TAGS_TTL_MS, answer: this.#askVersionTag(id, vendor) };
        this.#versionTags.set(id, entry);
        void entry.answer.then(answer => {
          if (answer === NO_ANSWER && this.#versionTags.get(id) === entry) {
            this.#versionTags.delete(id);
          }
        });
        cached = entry;
      }
      return [id, await cached.answer];
    }));
  }

  #versionTags = new Map<string, { expires: number, answer: Promise<VersionAnswer> }>();

  // Never throws. A gatekeeper that throws, takes too long, or has no versionTag() (which an RPC
  // stub cannot tell from one that throws) did not answer.
  async #askVersionTag(id: string, vendor: Service<GatekeeperVendor>): Promise<VersionAnswer> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("No version tag in time.")),
          VERSION_TAG_TIMEOUT_MS);
    });
    try {
      // Always true of an RPC stub, whose every property is callable: this only narrows the
      // type, which also allows for the method's absence.
      if (typeof vendor.versionTag !== "function") throw new Error("No versionTag().");
      return await Promise.race([vendor.versionTag(), timeout]);
    } catch (err) {
      logger.warn("failed to read a gatekeeper's version tag", {
        event: "gatekeeper.version-tag.read.failed", gatekeeperId: id, error: err,
      });
      return NO_ANSWER;
    } finally {
      clearTimeout(timer);
    }
  }

  // Concurrent callers share one check. Resolves whether it succeeded.
  #checkForUpdate(install: DeployServiceInstall): Promise<boolean> {
    return this.#updateCheckInFlight ??= this.#runUpdateCheck(install)
        .finally(() => { this.#updateCheckInFlight = undefined; });
  }

  #updateCheckInFlight?: Promise<boolean>;

  // Never throws. A failure keeps the last success only if it was for the running release.
  async #runUpdateCheck({ releaseId, updateCheckUrl }: DeployServiceInstall): Promise<boolean> {
    let attemptedAt = Date.now();
    try {
      let result = await fetchLatestRelease(updateCheckUrl, releaseId);
      this.storage.updateCheck.put({ from: releaseId, attemptedAt, checkedAt: attemptedAt, result });
      return true;
    } catch (error) {
      logger.warn("failed to check for a newer release", {
        event: "deployment.update-check.failed", error,
      });
      let previous = this.storage.updateCheck.get();
      this.storage.updateCheck.put(previous?.from === releaseId
          ? { ...previous, attemptedAt } : { from: releaseId, attemptedAt });
      return false;
    }
  }

  // --- Deployment admin config ---

  // Every read of the stored config goes through the same normalization as the KV mirror. A
  // config persisted before a field existed is missing that field entirely; in particular,
  // userSearchEnabled has a dependent default and cannot be restored by a simple defaults spread.
  #config(): AdminConfig {
    return effectiveAdminConfig(this.storage.adminConfig.get(), adminConfigSeed(this.env));
  }

  getAdminConfig(): AdminConfig {
    return this.#config();
  }

  /** The stored config once every change in flight has committed or been rolled back, for a caller
   * that acts on it irreversibly: a change stores its config before its KV mirror write, and rolls
   * it back if that write fails. */
  async committedAdminConfig(): Promise<AdminConfig> {
    await this.adminConfigMutationTail;
    return this.#config();
  }

  // The one writer of the stored config. `actor` is the admin making the change, which is recorded
  // in the audit log before anything is stored, so that a change whose record cannot be written is
  // refused; null for a write that records nothing: the deployment's own, or one whose change its
  // caller has already recorded.
  async #mutateAdminConfig(actor: AdminSettingActor | null,
                           mutate: (config: AdminConfig) => AdminConfig): Promise<void> {
    let previousMutation = this.adminConfigMutationTail;
    let { promise, resolve: release } = Promise.withResolvers<void>();
    this.adminConfigMutationTail = promise;
    await previousMutation;
    try {
      // Only an explicit null records nothing: an RPC caller that leaves the actor out is refused.
      if (actor === undefined) throw new TypeError("A change to the admin config needs its actor.");
      // The raw slot, null before the first write, is what a failed write restores: restoring the
      // seeded config read from it would leave the seed in place as if it had been saved.
      let stored = this.storage.adminConfig.get();
      let current = this.#config();
      let next = mutate(current);
      // A no-op records nothing, but is still written: it may be a retry repairing the KV mirror.
      let changes = actor === null ? [] : diffAdminConfig(current, next);
      if (actor !== null && changes.length > 0) await this.#recordSetting(actor, changes, current);
      // Set after the diff: it is the config's own bookkeeping, no setting an admin changed.
      if (!next.modelsSaved && changesModelSettings(current, next)) {
        next = { ...next, modelsSaved: true };
      }
      this.storage.adminConfig.put(next);
      try {
        await this.env.BLUEPRINTS.put(ADMIN_CONFIG_KEY, serializeAdminConfig(next));
      } catch (error) {
        // The record stays: it records the attempt (see AdminSettingRecord).
        this.storage.adminConfig.put(stored);
        throw error;
      }
    } finally {
      release();
    }
  }

  // Append `actor`'s change to the deployment-wide audit log, kept as long as `config` says.
  // Throws when it cannot be appended, which refuses the change.
  async #recordSetting(actor: AdminSettingActor, changes: AdminSettingChange[],
                       config: AdminConfig): Promise<void> {
    await this.audits.getByName("").append({ kind: "setting", at: new Date(), ...actor, changes },
        adminAccessPolicy(config, this.env).retentionDays);
  }

  /**
   * Merge a partial update into the admin config and mirror it to KV, recording the change `actor`
   * makes. Callers (AdminApiImpl) validate scalar values; this just persists atomically.
   */
  updateAdminConfig(patch: Partial<AdminConfig>, actor: AdminSettingActor): Promise<void> {
    return this.#mutateAdminConfig(actor, config => ({ ...config, ...patch }));
  }

  /**
   * Read all admin-managed settings for the admin UI in one call: the stored config plus the live
   * resource catalog (every bound gatekeeper's resource types annotated with their enabled state),
   * and the admin access level and audit retention as chosen, bounded by the environment and
   * enforced.
   *
   * `adminUserId` is the requesting admin's user id (email/username), forwarded to each gatekeeper's
   * getSupportedResources(). Most gatekeepers ignore it, but RBAC-gated ones (e.g. the internal GTM
   * Data gatekeeper) only reveal their resources to users with the right permission — so without it
   * they'd be hidden from the admin Gatekeepers tab.
   */
  async getSettings(adminUserId: string): Promise<Omit<AdminSettingsView, "superAdmin">> {
    let config = this.#config();
    let policy = adminAccessPolicy(config, this.env);
    return {
      signupsEnabled: config.signupsEnabled,
      userSearchEnabled: config.userSearchEnabled,
      snapshotSharingEnabled: config.snapshotSharingEnabled,
      siteName: config.siteName,
      siteLogo: siteLogoImage(config.siteLogoConfigured),
      instanceInstructions: config.instanceInstructions,
      announcement: config.announcement,
      banner: config.banner,
      accentColor: config.accentColor,
      restrictedWebFetchHosts: config.restrictedWebFetchHosts,
      restrictedWebFetchApprovals: config.restrictedWebFetchApprovals,
      resourceVendors: await this.#listResourceConfig(config, adminUserId),
      formats: await this.#listFormatConfig(config),
      gatewayModels: this.#listGatewayModels(config),
      adminWorkspaceAccess: {
        effective: policy.access,
        chosen: config.adminWorkspaceAccess,
        max: maxAdminWorkspaceAccess(this.env),
      },
      adminAuditRetentionDays: {
        effective: policy.retentionDays,
        chosen: config.adminAuditRetentionDays,
        min: minAdminAuditRetentionDays(this.env),
      },
      ...(feedbackReportsEnabled(this.env) && {
        feedbackReportRetentionDays: {
          effective: policy.feedbackReportRetentionDays,
          chosen: config.feedbackReportRetentionDays,
          min: minFeedbackReportRetentionDays(this.env),
        },
      }),
    };
  }

  /**
   * Set the access level admins choose for inspectWorkspace() and inspectUser(), recording the
   * change `actor` makes. Throws for a value that is not a level, and for a level above the one
   * ADMIN_WORKSPACE_ACCESS_MAX allows, which a compromised admin session can never raise.
   */
  async setAdminWorkspaceAccess(access: AdminWorkspaceAccess, actor: AdminSettingActor)
      : Promise<void> {
    if (!isAdminWorkspaceAccess(access)) {
      throw new Error(`Invalid admin workspace access: ${access}`);
    }
    let max = maxAdminWorkspaceAccess(this.env);
    if (lowerAdminWorkspaceAccess(access, max) !== access) {
      throw new Error(`Admin access can't be set above "${max}", the most this deployment's ` +
          "ADMIN_WORKSPACE_ACCESS_MAX allows.");
    }
    await this.#mutateAdminConfig(actor, config => ({ ...config, adminWorkspaceAccess: access }));
  }

  /**
   * Set how many days admins choose to keep audit records for, recording the change `actor` makes.
   * Throws unless a whole number from the minimum ADMIN_AUDIT_RETENTION_MIN_DAYS sets to
   * MAX_ADMIN_AUDIT_RETENTION_DAYS.
   */
  async setAdminAuditRetentionDays(days: number, actor: AdminSettingActor): Promise<void> {
    let min = minAdminAuditRetentionDays(this.env);
    if (!Number.isInteger(days) || days < min || days > MAX_ADMIN_AUDIT_RETENTION_DAYS) {
      throw new Error(`The audit retention must be a whole number of days from ${min}, the ` +
          `fewest this deployment's ADMIN_AUDIT_RETENTION_MIN_DAYS allows, to ` +
          `${MAX_ADMIN_AUDIT_RETENTION_DAYS}.`);
    }
    await this.#mutateAdminConfig(actor, config => ({ ...config, adminAuditRetentionDays: days }));
  }

  /**
   * Set how many days admins choose to keep feedback reports for, recording the change `actor`
   * makes. Throws unless a whole number from the minimum FEEDBACK_REPORT_RETENTION_MIN_DAYS sets to
   * MAX_FEEDBACK_REPORT_RETENTION_DAYS. Refused `off` while the deployment takes no feedback
   * reports.
   */
  async setFeedbackReportRetentionDays(days: number, actor: AdminSettingActor): Promise<void> {
    if (!feedbackReportsEnabled(this.env)) throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.off);
    let min = minFeedbackReportRetentionDays(this.env);
    if (!Number.isInteger(days) || days < min || days > MAX_FEEDBACK_REPORT_RETENTION_DAYS) {
      throw new Error(`The feedback report retention must be a whole number of days from ${min}, ` +
          `the fewest this deployment's FEEDBACK_REPORT_RETENTION_MIN_DAYS allows, to ` +
          `${MAX_FEEDBACK_REPORT_RETENTION_DAYS}.`);
    }
    await this.#mutateAdminConfig(actor, config => ({ ...config, feedbackReportRetentionDays: days }));
  }

  // --- Requests to read a workspace's content without its owner, or to transfer it ---
  //
  // A request to transfer a workspace (AdminContentRequest.transfer) is kept and decided as one
  // to read its content is, with what differs said on each method: `transfer` says which kind a
  // caller means, and a request of the other kind is refused `requestNotFound`.
  //
  // A request is stored while it is pending and for a day after it is resolved. A request and a
  // denial are each recorded in the deployment-wide audit log before they are stored, so that a
  // step whose record cannot be written is not taken. An approval is claimed here, recorded by the
  // workspace before it stores the grant (see OverseerDurableObject.grantAdminContent()), and the
  // grant's id is stored here once the workspace has given it. A request that runs out records
  // nothing: no admin did anything. Nothing here reads or changes the workspace a request names.
  // There is no alarm: every method sweeps what it reads as it reads it (see
  // #sweepContentRequest()), the stored requests all or, for a lookup by id, those ids alone.

  // Runs `run` once everything queued before it has finished, whether that succeeded or threw
  // (see contentRequestTail). Every method below is one such run, and nothing inside one queues
  // another.
  #serializeContentRequests<T>(run: () => Promise<T>): Promise<T> {
    let result = this.contentRequestTail.then(run);
    this.contentRequestTail = result.then(() => {}, () => {});
    return result;
  }

  // The request stored under `id`, of the kind `transfer` says when given. Ids are
  // crypto.randomUUID()s, so a string of any other length names none, and is never used as a
  // storage key.
  #storedContentRequest(id: string, transfer?: boolean): AdminContentRequest {
    let request = this.#findRequest(id);
    if (!request || (transfer !== undefined && (request.transfer !== undefined) !== transfer)) {
      throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.requestNotFound);
    }
    return request;
  }

  // Where requests of `request`'s kind are stored: transfers apart from content requests (see
  // `transferRequests`).
  #requestsLike({transfer}: AdminContentRequest) {
    return transfer ? this.storage.transferRequests : this.storage.contentAccessRequests;
  }

  // The request stored under `id`, of either kind.
  #findRequest(id: string): AdminContentRequest | undefined {
    if (id.length !== 36) return undefined;
    return this.storage.contentAccessRequests.get(id) ?? this.storage.transferRequests.get(id);
  }

  // Appends `actor`'s step `method` of `request` to the deployment-wide audit log. Throws when it
  // cannot be appended, which refuses the step.
  async #recordContentRequest(request: AdminContentRequest, method: AdminGrantMethod,
                              actor: AdminGrantActor): Promise<void> {
    let { id, workspaceId, workspaceOwner, workspaceTitle, reason, requestedBy, transfer } = request;
    await this.audits.getByName("").append({
      kind: "grant", at: new Date(), ...actor, workspaceId, workspaceOwner, workspaceTitle, reason,
      method, requestId: id, requestedBy,
      ...transfer && { transfer: {
        newOwner: transfer.newOwner, keepPreviousOwner: transfer.keepPreviousOwner,
      } },
    }, adminAccessPolicy(await this.committedAdminConfig(), this.env).retentionDays);
  }

  // Goes through the stored requests and, with nothing awaited, sweeps each (see
  // #sweepContentRequest()). Returns those still stored, as they now stand: one read of them all.
  #sweepContentRequests(): AdminContentRequest[] {
    let now = Date.now();
    let stored =
        [...this.storage.contentAccessRequests.list(), ...this.storage.transferRequests.list()];
    return stored.flatMap(request => {
      let swept = this.#sweepContentRequest(request, now);
      return swept ? [swept] : [];
    });
  }

  // Brings one stored request up to date, with nothing awaited, and returns it as it now stands,
  // or undefined once it is forgotten: ends a pending one that has run out ("expired": at its
  // `expiresAt`, or sooner, with an `error`, once its requester is no longer a deployment admin),
  // fails an approved one whose workspace never gave its grant within CONTENT_REQUEST_SETTLE_MS
  // (the session that carried the approval was lost; the request is never approved again), and
  // forgets any other a day after it was resolved.
  #sweepContentRequest(request: AdminContentRequest, now: number): AdminContentRequest | undefined {
    let resolvedAt = request.resolvedAt?.getTime() ?? 0;
    let swept: AdminContentRequest | undefined = request;
    if (request.state === "pending") {
      let overdue = request.expiresAt.getTime() <= now;
      if (overdue || !isDeploymentAdmin(this.env, request.requestedBy)) {
        swept = {
          ...request, state: "expired",
          resolvedAt: new Date(Math.min(now, request.expiresAt.getTime())),
          ...(!overdue && { error: "Its requester is no longer a deployment admin." }),
        };
      }
    } else if (awaitsWorkspace(request)) {
      if (resolvedAt + CONTENT_REQUEST_SETTLE_MS <= now) {
        swept = { ...request, state: "failed", error: GRANT_ANSWER_LOST };
      }
    } else if (resolvedAt + RESOLVED_CONTENT_REQUEST_KEPT_MS <= now) {
      swept = undefined;
    }
    if (swept === undefined) this.#requestsLike(request).delete(request.id);
    else if (swept !== request) this.#requestsLike(request).put(swept);
    return swept;
  }

  /** Records the request, then stores it (state "pending"). Refused, recording nothing,
   * `requestPending` while the workspace has a request pending or approved without the workspace's
   * answer, so that no second approval runs beside one, and `tooManyRequests` while
   * MAX_PENDING_CONTENT_REQUESTS are pending. */
  requestContentAccess(request: AdminContentRequest, actor: AdminGrantActor): Promise<void> {
    if (request.transfer) throw new TypeError("A transfer is requested through requestTransfer().");
    return this.#storeNewRequest(request, actor);
  }

  /** As requestContentAccess(), for a request to give the workspace a new owner. A method of its
   * own because an object still running a Worker from before transfers has none of this name:
   * it refuses the call, where it would have stored a transfer handed to requestContentAccess()
   * among the content requests its approvals read. */
  requestTransfer(request: AdminContentRequest, actor: AdminGrantActor): Promise<void> {
    if (!request.transfer) throw new TypeError("A transfer names its new owner.");
    return this.#storeNewRequest(request, actor);
  }

  #storeNewRequest(request: AdminContentRequest, actor: AdminGrantActor): Promise<void> {
    return this.#serializeContentRequests(async () => {
      requireAdmin(this.env, actor.admin);
      let requests = this.#sweepContentRequests();
      let pending = requests.filter(stored => stored.state === "pending");
      if (requests.some(stored => stored.workspaceId === request.workspaceId
          && (stored.state === "pending" || awaitsWorkspace(stored)))) {
        throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.requestPending);
      }
      if (pending.length >= MAX_PENDING_CONTENT_REQUESTS) {
        throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.tooManyRequests);
      }
      await this.#recordContentRequest(request,
          request.transfer ? "requestOwnershipTransfer" : "requestContentAccess", actor);
      this.#requestsLike(request).put(request);
    });
  }

  /** The stored requests `query` asks for, as AdminApi.listContentAccessRequests() lists them: the
   * pending ones first, the soonest to expire first, then the rest, the latest resolved first. */
  listContentAccessRequests(query: AdminContentRequestQuery = {}): Promise<AdminContentRequest[]> {
    return this.#serializeContentRequests(async () => {
      let now = Date.now();
      let requests: AdminContentRequest[];
      if (query.ids === undefined) {
        requests = this.#sweepContentRequests();
      } else {
        // Each id is read and swept alone, so a page's lookup costs a read per id, not the backlog.
        requests = [...new Set(query.ids)].flatMap(id => {
          let stored = this.#findRequest(id);
          let swept = stored && this.#sweepContentRequest(stored, now);
          return swept ? [swept] : [];
        });
      }
      let at = (request: AdminContentRequest) => request.state === "pending"
          ? request.expiresAt.getTime() : -(request.resolvedAt?.getTime() ?? 0);
      return requests
          .filter(request => !query.pending || request.state === "pending")
          .toSorted((a, b) =>
              Number(b.state === "pending") - Number(a.state === "pending") || at(a) - at(b));
    });
  }

  /** The request stored under `id`, swept first so that one past its expiry is never read as
   * pending. */
  getContentAccessRequest(id: string): Promise<AdminContentRequest> {
    return this.#serializeContentRequests(async () => {
      let swept = this.#sweepContentRequest(this.#storedContentRequest(id), Date.now());
      if (!swept) throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.requestNotFound);
      return swept;
    });
  }

  /**
   * Claims the pending request `id` for `actor`'s approval: "pending" becomes "approved", once.
   * Refused `requestNotPending` for a request that has left "pending", an overdue one included,
   * `superAdminRequired` for an admin who is not a super admin (isSuperAdmin()), which leaves it
   * pending, and `contentOff` while the level in force is below "content". A super admin may claim
   * any request, their own included. Not recorded: the workspace
   * records the approval before it stores the grant. Returns the request.
   *
   * A transfer is bounded by ADMIN_WORKSPACE_WRITES in place of the level (`writesOff`), and is
   * claimed through claimTransfer().
   */
  claimContentAccess(id: string, actor: AdminGrantActor): Promise<AdminContentRequest> {
    return this.#claimRequest(id, actor, false);
  }

  /** As claimContentAccess(), for a transfer. A method of its own, as requestTransfer() is and
   * for its reason: an object from before transfers would take a kind passed as an argument for
   * nothing, and approve the content request `id` named. */
  claimTransfer(id: string, actor: AdminGrantActor): Promise<AdminContentRequest> {
    return this.#claimRequest(id, actor, true);
  }

  #claimRequest(id: string, actor: AdminGrantActor, transfer: boolean)
      : Promise<AdminContentRequest> {
    return this.#serializeContentRequests(async () => {
      requireAdmin(this.env, actor.admin);
      this.#sweepContentRequests();
      let request = this.#storedContentRequest(id, transfer);
      if (request.state !== "pending") {
        throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.requestNotPending);
      }
      if (!isSuperAdmin(this.env, actor.admin)) {
        throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.superAdminRequired);
      }
      if (request.transfer) {
        if (!adminWorkspaceWritesEnabled(this.env)) {
          throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.writesOff);
        }
      } else if (adminAccessPolicy(await this.committedAdminConfig(), this.env).access !== "content") {
        throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.contentOff);
      }
      // Read again: the config read awaited. The tail holds every other transition back, so
      // nothing but a request running out can have changed it.
      request = this.#storedContentRequest(id);
      if (request.state !== "pending" || Date.now() >= request.expiresAt.getTime()) {
        throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.requestNotPending);
      }
      let approved: AdminContentRequest =
          { ...request, state: "approved", resolvedBy: actor.admin, resolvedAt: new Date() };
      this.#requestsLike(approved).put(approved);
      return approved;
    });
  }

  /** Stores what the workspace answered to the claimed request `id`: the grant it gave, whether
   * it changed hands (AdminOwnershipTransfer.completed), or why it did neither ("failed"). A
   * request already settled, by an earlier call or by the sweep, is returned as it is, except
   * that an answer the workspace confirmed replaces the sweep's "answer lost": the claim stays
   * spent, and what the workspace did is what is recorded. Returns the request. */
  settleContentAccess(id: string, result: ApprovalAnswer): Promise<AdminContentRequest> {
    return this.#serializeContentRequests(async () => {
      let request = this.#storedContentRequest(id);
      // The request with the workspace's answer, which an error is not.
      let answered = (claimed: AdminContentRequest): AdminContentRequest | undefined =>
          "grantId" in result ? { ...claimed, grantId: result.grantId }
          : "completed" in result && claimed.transfer
              ? { ...claimed, transfer: { ...claimed.transfer, completed: result.completed } }
          : undefined;
      if (request.state === "failed" && request.error === GRANT_ANSWER_LOST) {
        let { error: _lost, ...claimed } = request;
        let confirmed = answered({ ...claimed, state: "approved" });
        if (!confirmed) return request;
        this.#requestsLike(confirmed).put(confirmed);
        return confirmed;
      }
      if (!awaitsWorkspace(request)) return request;
      let settled: AdminContentRequest = answered(request) ?? { ...request, state: "failed",
          error: cutAdminAuditText("error" in result ? result.error : "The workspace's answer " +
              "was not one to this kind of request.", MAX_ADMIN_AUDIT_ARG_LENGTH) };
      this.#requestsLike(settled).put(settled);
      return settled;
    });
  }

  /** Records that `actor` denied the pending request `id`, then stores it as denied. Refused
   * `requestNotPending` for a request that has left "pending", an overdue one included. */
  denyContentAccess(id: string, actor: AdminGrantActor): Promise<void> {
    return this.#denyRequest(id, actor, false);
  }

  /** As denyContentAccess(), for a transfer: a method of its own, as claimTransfer() is. */
  denyTransfer(id: string, actor: AdminGrantActor): Promise<void> {
    return this.#denyRequest(id, actor, true);
  }

  #denyRequest(id: string, actor: AdminGrantActor, transfer: boolean): Promise<void> {
    return this.#serializeContentRequests(async () => {
      requireAdmin(this.env, actor.admin);
      this.#sweepContentRequests();
      let request = this.#storedContentRequest(id, transfer);
      if (request.state !== "pending") {
        throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.requestNotPending);
      }
      await this.#recordContentRequest(request,
          transfer ? "denyOwnershipTransfer" : "denyContentAccess", actor);
      // Under the tail nothing else can have moved the request while its record was appended, so
      // it is not read again.
      this.#requestsLike(request).put(
          { ...request, state: "denied", resolvedBy: actor.admin, resolvedAt: new Date() });
    });
  }

  // --- Standard output formats ---

  // Admin view of the promoted formats: the deployment's curation joined with each blueprint, so
  // the panel can show what is being curated and flag entries whose blueprint has been deleted.
  async #listFormatConfig(config: AdminConfig): Promise<AdminFormat[]> {
    let bundled = new Set(BUNDLED_BLUEPRINTS.map(entry => entry.blueprintId));

    // Every entry, not just the offered ones: the panel exists to show what is disabled and what
    // points at a deleted blueprint.
    return (await listPromotedFormats(this.env, config.formats)).map(
        ({entry, metadata, declared, output}) => ({
          blueprintId: entry.blueprintId,
          blueprintTitle: metadata?.title ?? "",
          blueprintDescription: metadata?.description ?? "",
          output,
          declared,
          overrides: entry.overrides,
          enabled: entry.enabled,
          agentHint: entry.agentHint ?? "",
          missing: !metadata,
          bundled: bundled.has(entry.blueprintId),
        }));
  }

  // Read-modify-write one format entry within the DO, so concurrent admin edits can't clobber each
  // other. `mutate` returns the replacement list, or null to leave the config untouched.
  async #mutateFormats(actor: AdminSettingActor,
                       mutate: (formats: FormatCuration[]) => FormatCuration[] | null)
      : Promise<void> {
    await this.#mutateAdminConfig(actor, config => {
      let next = mutate(config.formats);
      // A no-op may be a retry after the prior KV write failed but DO storage succeeded. Mirror the
      // current config again so idempotent retries repair that partial failure.
      return next ? {...config, formats: next} : config;
    });
  }

  async promoteFormat(blueprintId: string, actor: AdminSettingActor): Promise<void> {
    let record = await readBlueprintKvRecord(this.env, blueprintId);
    if (!record) {
      throw new Error("Blueprint not found.");
    }
    await this.#mutateFormats(actor, formats => {
      // Idempotent so retrying after a KV mirror failure reaches #mutateFormats()'s repair write.
      if (formats.some(f => f.blueprintId === blueprintId)) return null;
      // A blueprint that declares no output still needs a stable grouping key before the admin can
      // name it. Generate that hidden implementation detail here; the panel only asks the admin for
      // the human-facing noun, plural and icon.
      let declared = sanitizeBlueprintOutput(record.metadata.output);
      return [...formats, {
        blueprintId,
        enabled: true,
        ...(declared ? {} : {overrides: {id: defaultOutputFormatId(blueprintId)}}),
      }];
    });
  }

  async removeFormat(blueprintId: string, actor: AdminSettingActor): Promise<void> {
    // Enforced here, not just in the panel: this is an RPC an admin session can call directly.
    // Withdrawing a bundled entry is `enabled: false`, which keeps its overrides, hint and
    // position.
    if (BUNDLED_BLUEPRINTS.some(entry => entry.blueprintId === blueprintId)) {
      throw new Error(
          "This format ships with the deployment, so it can't be removed. Turn it off instead.");
    }
    await this.#mutateFormats(actor, formats => {
      let next = formats.filter(f => f.blueprintId !== blueprintId);
      return next.length === formats.length ? null : next;
    });
  }

  async updateFormat(blueprintId: string, patch: AdminFormatPatch, actor: AdminSettingActor)
      : Promise<void> {
    await this.#mutateFormats(actor, formats => formats.map(entry => {
      if (entry.blueprintId !== blueprintId) return entry;

      let next: FormatCuration = {...entry};
      if (patch.enabled !== undefined) next.enabled = patch.enabled;
      if (patch.agentHint !== undefined) {
        // Truncated because every hint is repeated in the system prompt on every turn, so an
        // over-long one costs tokens on requests nobody connects back to this panel.
        let hint = patch.agentHint.trim().slice(0, MAX_AGENT_HINT);
        if (hint) next.agentHint = hint; else delete next.agentHint;
      }
      if (patch.overrides) {
        // null reverts a field to the blueprint's own declaration; absent leaves it alone.
        let merged: Record<string, unknown> = {...entry.overrides};
        for (let [key, value] of Object.entries(patch.overrides)) {
          if (value === null) delete merged[key]; else merged[key] = value;
        }
        let clean = sanitizeOutputOverrides(merged);
        if (clean) next.overrides = clean; else delete next.overrides;
      }
      return next;
    }));
  }

  async setFormatOrder(blueprintIds: string[], actor: AdminSettingActor): Promise<void> {
    await this.#mutateFormats(actor, formats => reorderFormats(formats, blueprintIds));
  }

  // --- AI Gateway models ---

  // The gateway's configuration. Throws outside AI Gateway mode, which has no models to manage.
  #requireGateway(): AiGatewayConfig {
    let gateway = getAiGatewayConfig(this.env);
    if (!gateway) throw new Error("This deployment does not provide models through AI Gateway.");
    return gateway;
  }

  // Admin view of the gateway models, or undefined outside AI Gateway mode. A gateway the
  // environment misconfigures reads the same way, so that it can't take the admin panel down.
  #listGatewayModels(config: AdminConfig): AdminSettingsView["gatewayModels"] {
    try {
      let gateway = getAiGatewayConfig(this.env);
      if (!gateway) return undefined;
      let models = new GatewayModels(gateway, config);
      return {
        providers: models.addableProviders,
        providerSettings: models.providerSettings,
        models: models.all.map(model => {
          let budget = compactionBudgetRange(model);
          return {
            ...model,
            reasoningLevels: gatewayReasoningLevels(
                model.provider, model.id, model.behavesLike, model.capabilities),
            builtInReasoning: gatewayBuiltInReasoning(
                model.provider, model.id, model.behavesLike, model.capabilities),
            builtInCompactionInputBudget: budget.builtIn,
            maxCompactionInputBudget: budget.max,
            runtimeKnown: isRuntimeModel(model.provider, model.id),
            ...(model.behavesLike !== undefined &&
                { behavesLikeKnown: isRuntimeModel(model.provider, model.behavesLike) }),
          };
        }),
        defaultReasoning: config.defaultReasoning,
        userModelsEnabled: models.userModels,
        modelsDevSuggestions: config.modelsDevSuggestions,
      };
    } catch (error) {
      logger.error("failed to read the AI Gateway models", {
        event: "gateway.models.read.failed", error,
      });
      return undefined;
    }
  }

  /**
   * Set how a gateway model is offered, atomically (read-modify-write within the DO). The model's
   * default mode is stored as absence, so setting it forgets the override.
   */
  async setGatewayModelMode(modelId: string, mode: GatewayModelMode, actor: AdminSettingActor)
      : Promise<void> {
    await this.#mutateAdminConfig(actor, config => {
      // Built from the config the mutation is handed, which is authoritative; the KV mirror the
      // user-facing paths read can trail it.
      let model = new GatewayModels(this.#requireGateway(), config).get(modelId);
      if (!model) throw new Error(`No such model: ${modelId}`);
      let modes = entriesWithout(config.modelModes, modelId);
      if (mode !== model.defaultMode) modes.push([modelId, mode]);
      return { ...config, modelModes: Object.fromEntries(modes) };
    });
  }

  /**
   * Replace what is set for a gateway model, atomically. Nothing set is stored as absence. The
   * reasoning level is not held to the model's own levels, since a request clamps it to them; the
   * compaction budget is held to the room the model's window leaves for a prompt.
   */
  async setGatewayModelSettings(modelId: string, settings: GatewayModelSettings,
                                actor: AdminSettingActor): Promise<void> {
    await this.#mutateAdminConfig(actor, config => {
      let models = new GatewayModels(this.#requireGateway(), config);
      let model = models.get(modelId);
      if (!model) throw new Error(`No such model: ${modelId}`);
      let budget = settings.compactionInputBudget;
      if (budget !== undefined) {
        let { max } = compactionBudgetRange(model);
        if (max <= 0) {
          throw new Error(`The "${model.name}" model's context window leaves no room for a ` +
              "compaction budget.");
        }
        if (!Number.isSafeInteger(budget) || budget <= 0 || budget > max) {
          throw new Error(`The compaction budget of the "${model.name}" model must be a whole ` +
              `number of tokens from 1 to ${max}.`);
        }
      }
      let allowed = settings.allowedModels;
      if (allowed !== undefined) {
        if (model.provider !== "cloudflare-auto-router") {
          throw new Error("Only the Auto Router model takes a list of allowed models.");
        }
        if (allowed.length === 0) {
          throw new Error("List at least one model for Auto Router to pick from, or leave the " +
              "list unset for the models of every enabled provider.");
        }
        if (allowed.length > MAX_ALLOWED_MODELS) {
          throw new Error(`List at most ${MAX_ALLOWED_MODELS} models for Auto Router.`);
        }
        let malformed = allowed.find(name => !isAllowedModelName(name.trim()));
        if (malformed !== undefined) {
          throw new Error(`"${malformed}" is not a gateway model name: name a model as ` +
              "provider/model, like anthropic/claude-sonnet-5.5, or a provider's every model, " +
              "like anthropic/*.");
        }
        // The list narrows the pool; it must not reach a provider the Models tab doesn't show. A
        // stored name whose provider was turned off since stays, as the pool leaves it out, so
        // that the model's other settings can still be saved.
        let stored = config.modelSettings[modelId]?.allowedModels ?? [];
        let foreign = allowed.find(name =>
            !models.enablesProviderOf(name.trim()) && !stored.includes(name.trim()));
        if (foreign !== undefined) {
          let prefixes = models.addableProviders
              .flatMap(provider => AUTO_ROUTER_PROVIDER_NAMES[provider]?.prefix ?? []);
          let among = prefixes.map(prefix => `${prefix}…`).join(", ");
          throw new Error(`"${foreign}" names a provider this deployment hasn't turned on, and ` +
              `Auto Router picks only among those that are on${among && `: ${among}`}.`);
        }
      }
      let entries = entriesWithout(config.modelSettings, modelId);
      let clean = sanitizeModelSettings(settings);
      if (clean) entries.push([modelId, clean]);
      return { ...config, modelSettings: Object.fromEntries(entries) };
    });
  }

  /** Set the reasoning level of the gateway models whose settings give none, or null for none. */
  async setDefaultReasoning(level: ReasoningLevel | null, actor: AdminSettingActor)
      : Promise<void> {
    this.#requireGateway();
    await this.updateAdminConfig({ defaultReasoning: level }, actor);
  }

  // The model `model` describes, as it is stored once added. Throws outside AI Gateway mode, and
  // unless the model may be added to `config`: it is well-formed, its provider is one a model may
  // be added under, its ID is free, the runtime knows the model it behaves like, and its window
  // leaves room for a prompt.
  #addableModel(model: GatewayModel, config: AdminConfig): GatewayModel {
    let added = sanitizeAddedModel(model);
    if (!added) {
      throw new Error(
          "Invalid model: it needs an ID and a name, neither over-long, and token limits that " +
          "are positive integers. The ID of a model it behaves like can't be over-long either.");
    }
    new GatewayModels(this.#requireGateway(), config).assertAddable(added);
    if (added.behavesLike !== undefined && !isRuntimeModel(added.provider, added.behavesLike)) {
      throw new Error(`"${added.behavesLike}" is not a model the runtime knows under ` +
          `provider "${added.provider}", so "${added.id}" can't behave like it.`);
    }
    // A response is reserved out of the window, so a reservation that fills it would leave
    // every chat on the model with no prompt to send.
    let { inputBudget, maxOutputTokens } =
        getModelTokenLimits(gatewayModelConfig(addedModel(added)));
    if (inputBudget <= 0) {
      throw new Error(`The "${added.name}" model's context window leaves no room for a ` +
          `prompt: ${maxOutputTokens} tokens of it are reserved for the response. Give the ` +
          "model an output limit under its context window.");
    }
    return added;
  }

  /**
   * Add a gateway model. Whether its ID is free is decided within the mutation, so that two
   * concurrent calls can't both add the same one.
   */
  async addGatewayModel(model: GatewayModel, actor: AdminSettingActor): Promise<void> {
    await this.#mutateAdminConfig(actor, config => {
      let added = this.#addableModel(model, config);
      // The ID was free, so a mode or settings stored under it belonged to a model that has since
      // left.
      return {
        ...config,
        addedModels: [...config.addedModels, added],
        modelModes: Object.fromEntries(entriesWithout(config.modelModes, added.id)),
        modelSettings: Object.fromEntries(entriesWithout(config.modelSettings, added.id)),
      };
    });
  }

  /** Remove an added gateway model, and with it the mode and settings it was given. */
  async removeGatewayModel(modelId: string, actor: AdminSettingActor): Promise<void> {
    this.#requireGateway();
    await this.#mutateAdminConfig(actor, config => {
      let addedModels = config.addedModels.filter(model => model.id !== modelId);
      if (addedModels.length === config.addedModels.length) {
        throw new Error(`No such added model: ${modelId}`);
      }
      // The catalog wins an ID it lists, so a mode or settings stored under one are the suggested
      // model's.
      if (isCatalogModel(modelId)) return { ...config, addedModels };
      return {
        ...config,
        addedModels,
        modelModes: Object.fromEntries(entriesWithout(config.modelModes, modelId)),
        modelSettings: Object.fromEntries(entriesWithout(config.modelSettings, modelId)),
      };
    });
  }

  /**
   * Turn a provider on or off beside the ones the environment lists, which are a floor. Off keeps
   * the modes and settings of the provider's models and the models added under it, all of which
   * return with it.
   */
  async setGatewayProviderEnabled(provider: AiModelProvider, enabled: boolean,
                                  actor: AdminSettingActor): Promise<void> {
    await this.#mutateAdminConfig(actor, config => {
      let gateway = this.#requireGateway();
      assertGatewayProvider(provider);
      if (gateway.providers.has(provider)) {
        // On already, with nothing to store.
        if (enabled) return config;
        throw new Error(`Provider "${provider}" is enabled by CF_AI_GATEWAY_PROVIDERS and can ` +
            "only be turned off there.");
      }
      let addedProviders = config.addedProviders.filter(added => added !== provider);
      if (enabled) addedProviders.push(provider);
      return { ...config, addedProviders };
    });
  }

  /** List the providers the gateway serves, and so their models, in the order `providers` gives. */
  async setGatewayProviderOrder(providers: AiModelProvider[], actor: AdminSettingActor)
      : Promise<void> {
    await this.#mutateAdminConfig(actor, config => {
      let served = new GatewayModels(this.#requireGateway(), config).providerSettings;
      assertPermutation(providers, served.map(({ provider }) => provider),
          "The provider order must list each provider AI Gateway serves exactly once.");
      return { ...config, providerOrder: providers };
    });
  }

  /** List an enabled provider's gateway models, in any mode, in the order `modelIds` gives. */
  async setGatewayModelOrder(provider: AiModelProvider, modelIds: string[],
                             actor: AdminSettingActor): Promise<void> {
    await this.#mutateAdminConfig(actor, config => {
      let models = new GatewayModels(this.#requireGateway(), config);
      assertGatewayProvider(provider);
      if (!models.providers.has(provider)) throw new Error(`Provider "${provider}" is off.`);
      let ids = models.all.filter(model => model.provider === provider).map(model => model.id);
      assertPermutation(modelIds, ids,
          `The order of the "${provider}" models must list each of them exactly once.`);
      return { ...config, modelOrder: { ...config.modelOrder, [provider]: modelIds } };
    });
  }

  /**
   * Ask the first suggested model of a provider for a few tokens through the gateway, on behalf
   * of the admin `adminUserId`, and report what happened. A request that fails is a result. The
   * environment alone decides how the request is routed, so a provider that is off can be tested.
   * Auto Router's request carries the pool its model picks from (see GatewayModels.autoRouterPool).
   *
   * Nothing is stored and the config mutation queue is not joined, so the other admin calls run
   * while the request is out.
   */
  async testGatewayProvider(provider: AiModelProvider, adminUserId: string)
      : Promise<GatewayModelTest> {
    let gateway = this.#requireGateway();
    assertGatewayProvider(provider);
    let [model] = Object.keys(SUGGESTED_MODELS[provider]);
    if (model === undefined) {
      throw new Error(`Provider "${provider}" has no suggested model to test.`);
    }
    let config: AiModelConfig = { provider, model, apiToken: "" };
    if (provider === "cloudflare-auto-router") {
      // Which model answers is the router's pick from its pool, so the test sends the pool the
      // router's model is given, the admin's allowed models included, for its pass to say that
      // one of those answered.
      let stored = this.#config();
      config.autoRouterPool = new GatewayModels(gateway, stored)
          .autoRouterPool(stored.modelSettings[model]?.allowedModels);
    }
    return this.#runTest(gateway, config, adminUserId, PROVIDER_TEST);
  }

  /**
   * Ask a gateway model for an answer the way a chat turn would, on behalf of the admin
   * `adminUserId`, and report what happened: the request goes out with the config the model runs
   * with, so with the reasoning level in effect for it, under the response cap of a test (see
   * AdminApi.testGatewayModel). A request that fails is a result. A model in any mode can be
   * tested, so that an admin can try one before enabling it.
   *
   * Like testGatewayProvider(), it stores nothing and stays out of the config mutation queue. The
   * config is the authoritative one, which the KV mirror the chats read can trail.
   */
  async testGatewayModel(modelId: string, adminUserId: string): Promise<GatewayModelTest> {
    let gateway = this.#requireGateway();
    let config = new GatewayModels(gateway, this.#config()).runConfig(modelId);
    if (!config) throw new Error(`No such model: ${modelId}`);
    return this.#runTest(gateway, config, adminUserId, MODEL_TEST);
  }

  /**
   * Test the gateway model `model` describes, without adding it and on behalf of the admin
   * `adminUserId`. One request sets no reasoning level and one is at each level the model would
   * list once added, least to most: each is sent as testGatewayModel() sends its own, with the
   * config the added model would run with at that level, and all are sent together. The results
   * come in that order, each with its level, which is null for the request that set none. A
   * request that fails is the result of its level alone. Throws for a model addGatewayModel()
   * would refuse, as it does.
   *
   * Like testGatewayModel(), it stores nothing and stays out of the config mutation queue: the
   * model is held to the config as this call reads it, and whether it may be added is for
   * addGatewayModel() to decide within its own mutation.
   */
  async testNewGatewayModel(model: GatewayModel, adminUserId: string)
      : Promise<GatewayModelLevelTest[]> {
    let gateway = this.#requireGateway();
    let added = addedModel(this.#addableModel(model, this.#config()));
    let levels = gatewayReasoningLevels(
        added.provider, added.id, added.behavesLike, added.capabilities);
    return Promise.all([null, ...levels].map(async reasoning => ({
      ...await this.#runTest(
          gateway, gatewayRunConfig(added, reasoning), adminUserId, MODEL_TEST),
      reasoning,
    })));
  }

  // Send the model `config` describes one prompt through the gateway, as `test` says to and on
  // behalf of the admin `adminUserId`, and report what happened.
  async #runTest(gateway: AiGatewayConfig, config: AiModelConfig, adminUserId: string,
                 test: GatewayTest): Promise<GatewayModelTest> {
    let model = config.model;
    let signal = AbortSignal.timeout(test.timeoutMs);
    let startedAt = Date.now();
    let failure: { status?: number, message: string } | undefined;
    // The gateway model Auto Router answered with, where the model is the router.
    let routedModel: string | undefined;
    try {
      let handle = getModel(this.env, config,
          { type: "user", id: adminUserId, name: adminUserId });
      await completeText(handle, {
        prompt: "Reply with OK.", maxTokens: Math.min(test.maxTokens, handle.model.maxTokens),
        thinking: test.thinking, signal,
        // Agent turns let the provider cache their prompts, so a model that rejects the cache
        // fields fails here rather than in the first turn.
        cache: true,
        // The request is the same every time, which a gateway that caches responses would
        // answer without asking the provider.
        headers: { "cf-aig-skip-cache": "true" },
      });
      routedModel = handle.lastResponse?.routedModel;
    } catch (error) {
      // The signal is this call's own, so nothing but the timeout aborts it.
      let message = signal.aborted
          ? `The model did not answer within ${test.timeoutMs / 1000} seconds.`
          : error instanceof Error ? error.message : String(error);
      let status = error instanceof AgentTurnError ? error.statusCode : undefined;
      failure = {
        ...(status !== undefined && { status }),
        message: testFailureMessage(message, gateway.apiToken),
      };
    }
    // The failure message stays out of the log: a provider words it.
    logger.info(test.logged, {
      event: test.event, modelId: model, outcome: failure ? "error" : "ok",
      statusCode: failure?.status, durationMs: Date.now() - startedAt,
    });
    return failure
        ? { model, ok: false, ...failure }
        : { model, ok: true, ...(routedModel !== undefined && { routedModel }) };
  }

  /** Set whether users may add models of their own to the ones the gateway provides. */
  async setUserModelsEnabled(enabled: boolean, actor: AdminSettingActor): Promise<void> {
    this.#requireGateway();
    await this.updateAdminConfig({ userModelsEnabled: enabled }, actor);
  }

  /** Set whether the admin UI may suggest models from models.dev while an admin adds one. */
  async setModelsDevSuggestions(enabled: boolean, actor: AdminSettingActor): Promise<void> {
    this.#requireGateway();
    await this.updateAdminConfig({ modelsDevSuggestions: enabled }, actor);
  }

  /** Enable/disable a single gatekeeper resource type atomically (read-modify-write within the DO). */
  async setResourceEnabled(
      vendorId: string, resourceTypeId: string, enabled: boolean, actor: AdminSettingActor): Promise<void> {
    vendorId = vendorId.toLowerCase();
    const vendor = this.vendors.get(vendorId);
    if (!vendor) throw new Error("Unknown gatekeeper vendor.");
    const resources = await vendor.getSupportedResources({ userId: actor.admin });
    const resource = findResourceType(resources, resourceTypeId)
      ?? findResourceType(resources, undefined, resourceTypeId);
    await this.#mutateAdminConfig(actor, config => {
      const legacy = new Set(config.disabledResources[vendorId] ?? []);
      if (!resource && (!enabled || !legacy.has(resourceTypeId))) {
        throw new Error("Unknown resource type; only an existing legacy restriction can be cleared.");
      }
      const disabled = new Set(config.disabledResourceTypeIds?.[vendorId] ?? []);
      // Upgrade only exact matches, leaving unknown restrictions visible and enforced.
      for (const type of resources) {
        if (type.id !== undefined && legacy.delete(type.urlPattern)) disabled.add(type.id);
      }
      if (resource) {
        if (resource.id !== undefined) {
          if (enabled) disabled.delete(resource.id); else disabled.add(resource.id);
        } else {
          if (enabled) legacy.delete(resource.urlPattern); else legacy.add(resource.urlPattern);
        }
      } else legacy.delete(resourceTypeId);
      const oldMap = { ...config.disabledResources };
      const idMap = { ...config.disabledResourceTypeIds };
      if (legacy.size) oldMap[vendorId] = [...legacy]; else delete oldMap[vendorId];
      if (disabled.size) idMap[vendorId] = [...disabled]; else delete idMap[vendorId];
      return { ...config, disabledResources: oldMap, disabledResourceTypeIds: idMap };
    });
  }

  async setSiteLogo(data: Uint8Array | null, actor: AdminSettingActor): Promise<boolean> {
    let previous = this.siteLogoMutationTail;
    let { promise, resolve: release } = Promise.withResolvers<void>();
    this.siteLogoMutationTail = promise;
    await previous;
    try {
      // Committed: a change in flight may set a shorter retention that its rollback undoes, and the
      // record's append prunes with this one.
      let current = await this.committedAdminConfig();
      // Recorded before R2 or the config changes, so the config writes below record nothing more.
      // A logo is recorded as its size and digest, never its bytes, so uploading the logo already
      // stored records nothing.
      let sha256 = data === null
          ? undefined : new Uint8Array(await crypto.subtle.digest("SHA-256", data)).toHex();
      let change = adminSettingChange("siteLogo", undefined,
          current.siteLogoConfigured ? await this.#storedSiteLogo(data === null) : "default",
          data === null ? "default" : { bytes: data.byteLength, sha256 });
      if (change) await this.#recordSetting(actor, [change], current);
      if (data === null) {
        await this.#mutateAdminConfig(null, config => ({ ...config, siteLogoConfigured: false }));
        try {
          await this.env.BLUEPRINT_CONTENT.delete(SITE_LOGO_R2_KEY);
        } catch (error) {
          logger.warn("failed to delete disabled site logo", {
            event: "site.logo.delete.failed", error,
          });
        }
        return false;
      }

      // R2 keeps the digest, so the next change can record what it replaces.
      await this.env.BLUEPRINT_CONTENT.put(SITE_LOGO_R2_KEY, data, {
        httpMetadata: { contentType: "image/png" }, sha256,
      });
      if (!current.siteLogoConfigured) {
        await this.#mutateAdminConfig(null, config => ({ ...config, siteLogoConfigured: true }));
      }
      return true;
    } finally {
      release();
    }
  }

  // The stored custom logo as a record names it: its size and digest, or "custom" for one stored
  // without a digest, before logos were recorded. A reset (`resetting`) needs nothing from R2, so
  // when R2 cannot say it names the logo "custom"; an upload fails instead, since an unchanged one
  // would then record a change that never happened.
  async #storedSiteLogo(resetting: boolean): Promise<unknown> {
    let object: R2Object | null;
    try {
      object = await this.env.BLUEPRINT_CONTENT.head(SITE_LOGO_R2_KEY);
    } catch (error) {
      if (!resetting) throw error;
      logger.warn("failed to read the stored site logo's digest", {
        event: "site.logo.head.failed", error,
      });
      return "custom";
    }
    let sha256 = object?.checksums.sha256;
    return object && sha256
        ? { bytes: object.size, sha256: new Uint8Array(sha256).toHex() } : "custom";
  }

  /**
   * Set a gatekeeper's availability atomically (read-modify-write within the DO). Routes by kind: an
   * auto-provisioning ("ambient") gatekeeper stores its three-state mode in ambientGatekeeperModes
   * (default stored as absence); an ordinary gatekeeper stores a binary enabled/disabled in
   * disabledGatekeepers and rejects the ambient-only 'optional'.
   */
  async setGatekeeperMode(vendorId: string, mode: AmbientGatekeeperMode, actor: AdminSettingActor)
      : Promise<void> {
    vendorId = vendorId.toLowerCase();
    let vendor = this.vendors.get(vendorId);
    let autoProvisions = !!vendor && (await vendor.describe()).autoProvisionsAccount === true;
    if (autoProvisions) {
      await this.#mutateAdminConfig(actor, config => {
        let modes = { ...config.ambientGatekeeperModes };
        if (mode === DEFAULT_AMBIENT_GATEKEEPER_MODE) delete modes[vendorId]; else modes[vendorId] = mode;
        return { ...config, ambientGatekeeperModes: modes };
      });
    } else {
      if (mode === "optional") {
        throw new Error(`"${vendorId}" is not an auto-provisioning gatekeeper; use 'enabled' or 'disabled'.`);
      }
      await this.#mutateAdminConfig(actor, config => {
        let disabled = new Set(config.disabledGatekeepers);
        if (mode === "enabled") disabled.delete(vendorId); else disabled.add(vendorId);
        return { ...config, disabledGatekeepers: [...disabled] };
      });
    }
  }

  // Admin view of every bound gatekeeper's resource types, annotated with their enabled state.
  // Unlike the user-facing listGatekeeperVendors, this does NOT hide disabled resources (so admins
  // can re-enable them). `adminUserId` is forwarded to getSupportedResources() so RBAC-gated
  // gatekeepers still surface for an admin who has access to them.
  async #listResourceConfig(config: AdminConfig, adminUserId: string): Promise<AdminResourceVendor[]> {
    let disabledGatekeeperSet = new Set(config.disabledGatekeepers);

    let promises: Promise<AdminResourceVendor | null>[] = [];
    for (let [id, vendor] of this.vendors) {
      promises.push((async () => {
        try {
          let [description, supportedResources] = await Promise.all([
            vendor.describe(),
            vendor.getSupportedResources({ userId: adminUserId }),
          ]);
          if (description.autoProvisionsAccount) {
            // Auto-provisioning ("ambient") gatekeeper: a three-state mode, no resources to toggle.
            let mode = ambientGatekeeperMode(config, id);
            return {
              vendorId: id,
              displayName: description.displayName,
              logo: description.logo,
              autoProvisions: true,
              ambientMode: mode,
            };
          }
          if (supportedResources.length === 0 && !config.disabledResources[id]?.length) {
            // Nothing to toggle for this gatekeeper.
            return null;
          }
          let unresolved = unresolvedResourceRestrictions(config, id, supportedResources);
          return {
            vendorId: id,
            displayName: description.displayName,
            logo: description.logo,
            autoProvisions: false,
            enabled: !disabledGatekeeperSet.has(id),
            resources: [...supportedResources.map(r => ({
              resourceTypeId: getResourceTypeId(r),
              urlPattern: r.urlPattern,
              title: r.title,
              description: r.description,
              icon: r.icon,
              enabled: !isResourceDisabled(config, id, r, supportedResources),
            })), ...unresolved.map(pattern => ({
              urlPattern: pattern,
              title: "Unavailable resource type",
              description: "This saved restriction blocks the vendor because its pattern no longer matches a type. Enable this row to remove the restriction explicitly.",
              enabled: false,
            }))],
          };
        } catch (err) {
          logger.warn("failed to read resource config for gatekeeper", {
            event: "gatekeeper.resource.config.read.failed", gatekeeperId: id, error: err,
          });
          return null;
        }
      })());
    }

    let vendors = (await Promise.all(promises)).filter((v): v is AdminResourceVendor => v !== null);
    // Show auto-provisioned ("ambient") gatekeepers first; preserve the existing order otherwise.
    vendors.sort((a, b) => Number(b.autoProvisions) - Number(a.autoProvisions));
    // The admin connection is no vendor's, but is turned off here as one is (see
    // adminConnectionEnabled()). It has no resource types to toggle.
    vendors.push({
      vendorId: ADMIN_CONNECTION_ID, displayName: "Deployment admin (Admin API)",
      autoProvisions: false, enabled: adminConnectionEnabled(config), resources: [],
    });
    return vendors;
  }
}

// Capability for managing and investigating the deployment, obtained via
// AuthenticatedApi.getAdminApi() (which is null for non-admins). The admin access check happens
// once, when the capability is minted in server.ts, so its methods don't re-check, with three
// exceptions. inspectWorkspace() and inspectUser() re-check, as openForAdmin() and every call on
// the view either mints do, since a view is what an admin holds that reads users' data.
// writeWorkspace() re-checks admin status and the environment's switch (ADMIN_WORKSPACE_WRITES),
// and the workspace checks both again in its own environment. The content access methods and the
// feedback report methods re-check admin status on every call: a request opens a user's workspace,
// and a report is what a user wrote to admins. Setting by setting, this is a thin
// validation+forwarding facade over the AdminSettings DO — fully user-independent — so a disabled
// gatekeeper/resource can't be re-enabled via a crafted request, and the client never receives a
// stub to the DO's internal methods. Every setting's change is recorded in the deployment's audit
// log before it takes effect (see #mutateAdminConfig()); what admins read and write of feedback
// reports is not (see the feedback report methods). Covers branding, agent instructions, signups,
// gatekeeper connector/resource availability, AI Gateway models, whether an update is available,
// the user and workspace directory, admin access to workspaces and to users' accounts, admin
// writes to workspaces, and feedback reports; authentication config stays env-var driven.
@validateRpc()
export class AdminApiImpl extends RpcTarget implements AdminApi {
  private admin: DurableObjectStub<AdminSettings>;
  private directories: DurableObjectNamespace<UserDirectoryDurableObject>;
  private audits: DurableObjectNamespace<AdminAuditDurableObject>;
  private overseers: DurableObjectNamespace<OverseerDurableObject>;
  private users: DurableObjectNamespace<UserDurableObject>;
  private feedbackReports: DurableObjectNamespace<FeedbackReportsDurableObject>;
  private via: AdminVia;
  #agent: { agent?: AdminAgentOrigin };
  #sessionId = crypto.randomUUID();

  /**
   * `adminUserId` is the requesting admin's canonical id and `caller` where their calls come from:
   * a client, by the label derived from its User-Agent, or the admin connection (AdminCaller). The
   * capability's audit `sessionId` is minted here, so there is one per
   * AuthenticatedApi.getAdminApi() call. Reaches the AdminSettings, UserDirectory, AdminAudit,
   * Overseer, User and FeedbackReports namespaces through `ctx.exports`, and reads ADMINS and the
   * admin access bounds from `env`. A write made through the admin connection also names its
   * agent (AdminAgentOrigin). `ctx` is kept for its waitUntil(), under which an approved content
   * access request is granted and settled even if its client hangs up (see
   * approveContentAccess()).
   */
  constructor(private ctx: Pick<ExecutionContext, "exports" | "waitUntil">, private env: Cloudflare.Env,
              private adminUserId: string, caller: AdminCaller) {
    super();
    this.via = caller.via;
    this.#agent = adminAgentOf(caller);
    this.admin = ctx.exports.AdminSettings.getByName("");
    this.directories = ctx.exports.UserDirectoryDurableObject;
    this.audits = ctx.exports.AdminAuditDurableObject;
    this.overseers = ctx.exports.OverseerDurableObject;
    this.users = ctx.exports.UserDurableObject;
    this.feedbackReports = ctx.exports.FeedbackReportsDurableObject;
  }

  // Who makes a change through `method` of this capability, as its audit record says.
  #actor(method: AdminSettingMethod): AdminSettingActor {
    return { admin: this.adminUserId, sessionId: this.#sessionId, via: this.via, method };
  }

  async getSettings(): Promise<AdminSettingsView> {
    // Decided here, by the check approveContentAccess() makes, so that what the caller is offered
    // matches what this Worker enforces.
    return { ...await this.admin.getSettings(this.adminUserId),
      superAdmin: isSuperAdmin(this.env, this.adminUserId) };
  }

  async setSignupsEnabled(enabled: boolean): Promise<void> {
    await this.admin.updateAdminConfig(
        { signupsEnabled: enabled }, this.#actor("setSignupsEnabled"));
  }

  async setUserSearchEnabled(enabled: boolean): Promise<void> {
    await this.admin.updateAdminConfig(
        { userSearchEnabled: enabled }, this.#actor("setUserSearchEnabled"));
  }

  async setSnapshotSharingEnabled(enabled: boolean): Promise<void> {
    await this.admin.updateAdminConfig(
        { snapshotSharingEnabled: enabled }, this.#actor("setSnapshotSharingEnabled"));
  }

  async setSiteName(name: string): Promise<void> {
    if (name.length > MAX_SITE_NAME_LENGTH) {
      throw new Error(`Site name too long (max ${MAX_SITE_NAME_LENGTH} characters).`);
    }
    await this.admin.updateAdminConfig({ siteName: name }, this.#actor("setSiteName"));
  }

  async setSiteLogo(data: Uint8Array | null): Promise<AdminSettingsView['siteLogo']> {
    if (data !== null) validateSiteLogo(data);
    return siteLogoImage(await this.admin.setSiteLogo(data, this.#actor("setSiteLogo")));
  }

  async setInstanceInstructions(text: string): Promise<void> {
    if (text.length > MAX_INSTANCE_INSTRUCTIONS_LENGTH) {
      throw new Error(`Instructions too long (max ${MAX_INSTANCE_INSTRUCTIONS_LENGTH} characters).`);
    }
    await this.admin.updateAdminConfig(
        { instanceInstructions: text }, this.#actor("setInstanceInstructions"));
  }

  async setRestrictedWebFetchHosts(hosts: string[]): Promise<string[]> {
    let restrictedWebFetchHosts = parseRestrictedWebFetchHosts(hosts);
    await this.admin.updateAdminConfig(
        { restrictedWebFetchHosts }, this.#actor("setRestrictedWebFetchHosts"));
    return restrictedWebFetchHosts;
  }

  async setRestrictedWebFetchApprovals(enabled: boolean): Promise<void> {
    await this.admin.updateAdminConfig(
        { restrictedWebFetchApprovals: enabled }, this.#actor("setRestrictedWebFetchApprovals"));
  }

  setResourceEnabled(vendorId: string, urlPattern: string, enabled: boolean): Promise<void> {
    return this.admin.setResourceEnabled(
        vendorId, urlPattern, enabled, this.#actor("setResourceEnabled"));
  }

  setGatekeeperMode(vendorId: string, mode: AmbientGatekeeperMode): Promise<void> {
    if (!isAmbientGatekeeperMode(mode)) {
      throw new Error(`Invalid gatekeeper mode: ${mode}`);
    }
    return this.admin.setGatekeeperMode(vendorId, mode, this.#actor("setGatekeeperMode"));
  }

  async setAnnouncement(text: string): Promise<void> {
    if (text.length > MAX_ANNOUNCEMENT_LENGTH) {
      throw new Error(`Announcement too long (max ${MAX_ANNOUNCEMENT_LENGTH} characters).`);
    }
    await this.admin.updateAdminConfig({ announcement: text }, this.#actor("setAnnouncement"));
  }

  async setBanner(text: string, color: BannerColor): Promise<void> {
    if (text.length > MAX_ANNOUNCEMENT_LENGTH) {
      throw new Error(`Banner too long (max ${MAX_ANNOUNCEMENT_LENGTH} characters).`);
    }
    if (!isBannerColor(color)) {
      throw new Error(`Invalid banner color: ${color}`);
    }
    await this.admin.updateAdminConfig({ banner: { text, color } }, this.#actor("setBanner"));
  }

  async setAccentColor(color: string): Promise<void> {
    if (color !== "" && !isHexColor(color)) {
      throw new Error(`Invalid accent color: ${color}`);
    }
    await this.admin.updateAdminConfig({ accentColor: color }, this.#actor("setAccentColor"));
  }

  isBlueprintFeatured(blueprintId: string): Promise<boolean | null> {
    return this.admin.isBlueprintFeatured(blueprintId);
  }

  setBlueprintFeatured(blueprintId: string, featured: boolean): Promise<void> {
    return this.admin.setBlueprintFeatured(
        blueprintId, featured, this.#actor("setBlueprintFeatured"));
  }

  promoteFormat(blueprintId: string): Promise<void> {
    return this.admin.promoteFormat(blueprintId, this.#actor("promoteFormat"));
  }

  removeFormat(blueprintId: string): Promise<void> {
    return this.admin.removeFormat(blueprintId, this.#actor("removeFormat"));
  }

  updateFormat(blueprintId: string, patch: AdminFormatPatch): Promise<void> {
    return this.admin.updateFormat(blueprintId, patch, this.#actor("updateFormat"));
  }

  setFormatOrder(blueprintIds: string[]): Promise<void> {
    return this.admin.setFormatOrder(blueprintIds, this.#actor("setFormatOrder"));
  }

  setGatewayModelMode(modelId: string, mode: GatewayModelMode): Promise<void> {
    return this.admin.setGatewayModelMode(modelId, mode, this.#actor("setGatewayModelMode"));
  }

  addGatewayModel(model: GatewayModel): Promise<void> {
    return this.admin.addGatewayModel(model, this.#actor("addGatewayModel"));
  }

  removeGatewayModel(modelId: string): Promise<void> {
    return this.admin.removeGatewayModel(modelId, this.#actor("removeGatewayModel"));
  }

  setUserModelsEnabled(enabled: boolean): Promise<void> {
    return this.admin.setUserModelsEnabled(enabled, this.#actor("setUserModelsEnabled"));
  }

  setModelsDevSuggestions(enabled: boolean): Promise<void> {
    return this.admin.setModelsDevSuggestions(enabled, this.#actor("setModelsDevSuggestions"));
  }

  setGatewayModelSettings(modelId: string, settings: GatewayModelSettings): Promise<void> {
    return this.admin.setGatewayModelSettings(
        modelId, settings, this.#actor("setGatewayModelSettings"));
  }

  setDefaultReasoning(level: ReasoningLevel | null): Promise<void> {
    return this.admin.setDefaultReasoning(level, this.#actor("setDefaultReasoning"));
  }

  setGatewayProviderEnabled(provider: AiModelProvider, enabled: boolean): Promise<void> {
    return this.admin.setGatewayProviderEnabled(
        provider, enabled, this.#actor("setGatewayProviderEnabled"));
  }

  setGatewayProviderOrder(providers: AiModelProvider[]): Promise<void> {
    return this.admin.setGatewayProviderOrder(providers, this.#actor("setGatewayProviderOrder"));
  }

  setGatewayModelOrder(provider: AiModelProvider, modelIds: string[]): Promise<void> {
    return this.admin.setGatewayModelOrder(
        provider, modelIds, this.#actor("setGatewayModelOrder"));
  }

  testGatewayProvider(provider: AiModelProvider): Promise<GatewayModelTest> {
    return this.admin.testGatewayProvider(provider, this.adminUserId);
  }

  testGatewayModel(modelId: string): Promise<GatewayModelTest> {
    return this.admin.testGatewayModel(modelId, this.adminUserId);
  }

  testNewGatewayModel(model: GatewayModel): Promise<GatewayModelLevelTest[]> {
    return this.admin.testNewGatewayModel(model, this.adminUserId);
  }

  getUpdateStatus(): Promise<DeploymentUpdateStatus | null> {
    return this.admin.getUpdateStatus();
  }

  checkForUpdates(): Promise<DeploymentUpdateStatus | null> {
    return this.admin.checkForUpdates();
  }

  setUpdateChecksEnabled(enabled: boolean): Promise<void> {
    return this.admin.setUpdateChecksEnabled(enabled, this.#actor("setUpdateChecksEnabled"));
  }

  setUpdateCheckIntervalMinutes(minutes: number): Promise<void> {
    return this.admin.setUpdateCheckIntervalMinutes(
        minutes, this.#actor("setUpdateCheckIntervalMinutes"));
  }

  setUpdateMinimumAgeHours(hours: number): Promise<void> {
    return this.admin.setUpdateMinimumAgeHours(hours, this.#actor("setUpdateMinimumAgeHours"));
  }

  setUpdateNoticeSnoozeHours(hours: number): Promise<void> {
    return this.admin.setUpdateNoticeSnoozeHours(
        hours, this.#actor("setUpdateNoticeSnoozeHours"));
  }

  // --- Users, workspaces and admin access ---

  async listUsers(options: AdminUserQuery = {}): Promise<AdminUserPage> {
    let limit = adminListLimit(options.limit);
    // Built field by field, so that nothing else the client sent reaches the directory.
    let { users, nextCursor } = await this.directories.getByName("").listUsers(
        { query: options.query, cursor: options.cursor, limit });
    let page = users.map(user => ({ ...user, isAdmin: isDeploymentAdmin(this.env, user.id) }));
    return nextCursor === undefined ? { users: page } : { users: page, nextCursor };
  }

  async listWorkspaces(options: AdminWorkspaceQuery = {}): Promise<AdminWorkspacePage> {
    let limit = adminListLimit(options.limit);
    return await this.directories.getByName("").listWorkspaces(
        { owner: options.owner, query: options.query, cursor: options.cursor, limit });
  }

  /**
   * What an open is checked for before its target is reached, in the order inspectWorkspace()
   * documents: the reason and the lifetime, that the caller is still a deployment admin, `target`
   * (the method's own check of the id it was given; its result is returned), and only then the
   * deployment's level, from the committed authoritative config rather than readAdminConfig()'s KV
   * mirror: a mirror still saying "metadata" after an admin turned access off must not mint a
   * view (the view's calls then read the mirror, which reaches them within about a minute).
   * `access` is that level: at "off" the method records the refused open itself and throws.
   */
  async #openTerms<T>(reason: string, options: AdminInspectOptions, target: () => T)
      : Promise<{ target: T; reason: string; access: AdminWorkspaceAccess; expiresAt: Date }> {
    reason = validateAdminAccessReason(reason);
    let lifetimeMs = adminViewLifetimeMs(options.lifetimeSeconds);
    if (!isDeploymentAdmin(this.env, this.adminUserId)) {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.notAdmin);
    }
    let checked = target();
    let { access } = adminAccessPolicy(await this.admin.committedAdminConfig(), this.env);
    let expiresAt = new Date(Date.now() + lifetimeMs);
    return { target: checked, reason, access, expiresAt };
  }

  async inspectWorkspace(workspaceId: string, reason: string,
      options: AdminWorkspaceInspectOptions = {}): Promise<RpcStub<AdminWorkspaceView>> {
    let requested = options.access ?? "metadata";
    // The workspace trusts the terms it is opened with, so an id no report has stops here.
    let { forFeedbackReport } = options;
    if (forFeedbackReport !== undefined &&
        (forFeedbackReport.length === 0 || forFeedbackReport.length > 128)) {
      throw new TypeError("An admin view's feedback report must be an id of at most 128 characters.");
    }
    if (forFeedbackReport !== undefined && !feedbackReportsEnabled(this.env)) {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.off);
    }
    let { target: id, reason: trimmedReason, access, expiresAt } =
        await this.#openTerms(reason, options, () => {
          try {
            return this.overseers.idFromString(workspaceId);
          } catch {
            throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound);
          }
        });
    // No view is opened while the level in force is "off", and none for content while it is
    // below "content". A view for content needs no grant yet: each of its calls looks for one.
    let refused = access === "off" ? ADMIN_ACCESS_ERROR_CODES.accessOff
        : requested === "content" && access !== "content" ? ADMIN_ACCESS_ERROR_CODES.contentOff
        : undefined;
    if (refused !== undefined) {
      // Refused before any workspace is reached, so its title and owner come from the directory.
      // Appended without a retention, as a view's records are: the directory read awaits, and a
      // retention an admin raised meanwhile must not be pruned to the one read above.
      let listing = await this.#directoryListing(id.toString());
      // An agent's id the directory does not list is named by no one (see
      // UNRESOLVED_GATEKEEPER_TARGET).
      let unresolved = this.via === "gatekeeper" && listing.ownerId === "";
      await this.audits.getByName("").append({
        kind: "workspace", at: new Date(), admin: this.adminUserId, sessionId: this.#sessionId,
        via: this.via, workspaceOwner: listing.ownerId,
        workspaceId: unresolved ? UNRESOLVED_GATEKEEPER_TARGET : id.toString(),
        workspaceTitle: listing.title, method: "inspectWorkspace",
        args: redactAdminAuditArgs({ expiresAt: expiresAt.toISOString() }, this.via),
        reason: trimmedReason, requested, access, exposed: "metadata", refused,
      });
      throw createAdminAccessError(refused);
    }

    // @ts-expect-error Cap'n Web RPC stubs and native RPC stubs are compatible but the type
    //     system doesn't know this.
    return this.#openForAdmin(id, trimmedReason, {
      via: this.via, access: requested, expiresAt,
      ...(forFeedbackReport !== undefined && { forFeedbackReport }),
    });
  }

  // Mint the view. A workspace that turns out not to exist leaves the directory (see
  // #dropIfMissing()).
  async #openForAdmin(id: DurableObjectId, reason: string, terms: AdminWorkspaceViewTerms) {
    try {
      return await this.overseers.get(id).openForAdmin(
          this.adminUserId, reason, this.#sessionId, terms);
    } catch (error) {
      await this.#dropIfMissing(id, error);
      throw error;
    }
  }

  // Drops the workspace `id` from the directory when `error` is its refusal `workspaceNotFound`:
  // the directory lists a workspace only until something finds it gone.
  async #dropIfMissing(id: DurableObjectId, error: unknown): Promise<void> {
    if (getAdminAccessErrorCode(error) !== ADMIN_ACCESS_ERROR_CODES.workspaceNotFound) return;
    try {
      await this.directories.getByName("").removeWorkspace(id.toString());
    } catch (removal) {
      logger.warn("failed to drop a missing workspace from the directory", {
        event: "admin.directory.heal.failed", error: removal,
      });
    }
  }

  // The title (clamped there to MAX_DIRECTORY_TEXT_LENGTH) and owner the directory lists for a
  // workspace, for the record of an open refused before it reaches the workspace: "" for each when
  // the directory lists none or cannot be asked, since the refusal is recorded either way.
  async #directoryListing(workspaceId: string): Promise<{ title: string; ownerId: string }> {
    try {
      return await this.directories.getByName("").workspaceListing(workspaceId) ??
          { title: "", ownerId: "" };
    } catch (error) {
      logger.warn("failed to read a workspace's listing from the directory", {
        event: "admin.directory.listing.failed", error,
      });
      return { title: "", ownerId: "" };
    }
  }

  async inspectUser(userId: string, reason: string, options: AdminInspectOptions = {})
      : Promise<RpcStub<AdminUserView>> {
    let { reason: trimmedReason, access, expiresAt } =
        await this.#openTerms(reason, options, () => {
          if (userId === "") throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.userNotFound);
        });
    if (access === "off") {
      // Refused before the account is reached, so the record names the id as the admin gave it,
      // unless an agent gave it (see UNRESOLVED_GATEKEEPER_TARGET). Appended without a
      // retention, as a view's records are.
      await this.audits.getByName("").append({
        kind: "user", at: new Date(), admin: this.adminUserId, sessionId: this.#sessionId,
        via: this.via, method: "inspectUser",
        userId: this.via === "gatekeeper" ? UNRESOLVED_GATEKEEPER_TARGET : userId,
        args: redactAdminAuditArgs({ expiresAt: expiresAt.toISOString() }, this.via),
        reason: trimmedReason, access: "off",
        refused: ADMIN_ACCESS_ERROR_CODES.accessOff,
      });
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.accessOff);
    }

    // Reaching the account by name creates none: openForAdmin() refuses an id that names no
    // account.
    // @ts-expect-error Cap'n Web RPC stubs and native RPC stubs are compatible but the type
    //     system doesn't know this.
    return this.users.getByName(userId).openForAdmin(
        this.adminUserId, trimmedReason, this.#sessionId, { via: this.via, expiresAt });
  }

  async listAdminAudit(options: AdminAuditQuery = {}): Promise<AdminAuditPage> {
    let limit = adminListLimit(options.limit);
    let { kind, admin, method, workspace, owner, exposed, pending, since, cursor } = options;
    let requestIds: string[] | undefined;
    if (pending) {
      // Through the method an admin lists them with, which refuses a caller no longer an admin.
      requestIds = (await this.listContentAccessRequests({ pending: true }))
          .map(request => request.id);
      if (requestIds.length === 0) return { records: [] };
    }
    return await this.audits.getByName("").list(
        { kind, admin, method, workspace, owner, exposed, requestIds, since, cursor, limit },
        await this.#retentionDays());
  }

  async getAdminAuditStats(options: AdminAuditStatsQuery = {}): Promise<AdminAuditStats> {
    let days = adminAuditStatsDays(options.days);
    return await this.audits.getByName("").stats(
        { days, kind: options.kind }, await this.#retentionDays());
  }

  // The retention the committed config and the environment give now: the log prunes with it, so a
  // shorter retention still in flight must not delete what its rollback would have kept.
  async #retentionDays(): Promise<number> {
    return adminAccessPolicy(await this.admin.committedAdminConfig(), this.env).retentionDays;
  }

  setAdminWorkspaceAccess(access: AdminWorkspaceAccess): Promise<void> {
    return this.admin.setAdminWorkspaceAccess(access, this.#actor("setAdminWorkspaceAccess"));
  }

  setAdminAuditRetentionDays(days: number): Promise<void> {
    return this.admin.setAdminAuditRetentionDays(days, this.#actor("setAdminAuditRetentionDays"));
  }

  setFeedbackReportRetentionDays(days: number): Promise<void> {
    return this.admin.setFeedbackReportRetentionDays(days, this.#actor("setFeedbackReportRetentionDays"));
  }

  /** The one caller of OverseerDurableObject.applyAdminWrite(), which validates the call, checks
   * the admin and the switch again in its own environment, and records the write before it runs. */
  async writeWorkspace(workspaceId: string, action: AdminWriteAction, args: AdminWriteArgs,
                       reason: string): Promise<void> {
    if (!isDeploymentAdmin(this.env, this.adminUserId)) {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.notAdmin);
    }
    if (!adminWorkspaceWritesEnabled(this.env)) {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.writesOff);
    }
    let id: DurableObjectId;
    try {
      id = this.overseers.idFromString(workspaceId);
    } catch {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound);
    }
    try {
      await this.overseers.get(id).applyAdminWrite({
        action, args, reason, admin: this.adminUserId, sessionId: this.#sessionId, via: this.via,
        ...this.#agent,
      });
    } catch (error) {
      await this.#dropIfMissing(id, error);
      // Never the reason or the arguments.
      logger.warn("an admin write failed", {
        event: "admin.write.failed", operation: action, error,
      });
      throw error;
    }
  }

  // --- Content access without the owner ---

  // Refuses a caller who is no longer a deployment admin.
  #requireAdmin(): void {
    requireAdmin(this.env, this.adminUserId);
  }

  // Who takes a step of a content access request through this capability, as its audit record
  // says.
  #grantActor(): AdminGrantActor {
    return { admin: this.adminUserId, sessionId: this.#sessionId, via: this.via };
  }

  async requestContentAccess(workspaceId: string, reason: string): Promise<AdminContentRequest> {
    this.#requireAdmin();
    reason = validateAdminAccessReason(reason);
    let id: DurableObjectId;
    try {
      id = this.overseers.idFromString(workspaceId);
    } catch {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound);
    }
    // Asked for only while content can be read: nothing is stored or recorded below "content".
    // The approval and the workspace check the level again.
    if (adminAccessPolicy(await this.admin.committedAdminConfig(), this.env).access !== "content") {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.contentOff);
    }

    // The workspace is never reached: its title and owner are the directory's, as for an open
    // refused before it reaches one. A request with no owner is not stored, since whoever approves
    // it must see whose workspace it opens. That refuses a workspace nobody has opened since the
    // directory began listing them, one the directory cannot be asked about, and one that does
    // not exist, all alike.
    let listing = await this.#directoryListing(id.toString());
    if (!listing.ownerId) throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.workspaceUnlisted);
    let requestedAt = new Date();
    let request: AdminContentRequest = {
      id: crypto.randomUUID(), workspaceId: id.toString(),
      workspaceTitle: cutAdminAuditText(listing.title, MAX_ADMIN_AUDIT_ARG_LENGTH),
      workspaceOwner: auditOwnerId(listing.ownerId), reason, requestedBy: this.adminUserId,
      via: this.via, requestedAt,
      expiresAt: new Date(requestedAt.getTime() + ADMIN_CONTENT_REQUEST_LIFETIME_SECONDS * 1000),
      state: "pending",
    };
    return await this.#storeRequest(request);
  }

  // Stores `request`, and approves it at once for a super admin.
  async #storeRequest(request: AdminContentRequest): Promise<AdminContentRequest> {
    let stored = request.transfer
        ? this.admin.requestTransfer(request, this.#grantActor())
        : this.admin.requestContentAccess(request, this.#grantActor());
    if (!isSuperAdmin(this.env, this.adminUserId)) {
      await stored;
      return request;
    }
    // A super admin's request is approved at once, through the path any approval takes, which
    // records the approval before the workspace gives any grant. The whole chain runs under waitUntil(),
    // as an approval's does, so that a client hanging up once the request is stored does not
    // leave it pending.
    let settled = stored.then(() => this.#approveOwnRequest(request));
    this.ctx.waitUntil(settled.catch(() => {}));
    return await settled;
  }

  // Approves a super admin's own request, just stored. Where the claim is refused for the
  // request's state, the level or the write switch, the caller gets the request as stored: still
  // pending, or decided by another admin in between. Any other refusal, `notAdmin` included, is
  // the caller's.
  async #approveOwnRequest({ id, transfer }: AdminContentRequest): Promise<AdminContentRequest> {
    try {
      return await this.#approve(id, transfer !== undefined);
    } catch (error) {
      let code = getAdminAccessErrorCode(error) ?? getAdminGrantErrorCode(error);
      if (code !== ADMIN_ACCESS_ERROR_CODES.contentOff
          && code !== ADMIN_ACCESS_ERROR_CODES.writesOff
          && code !== ADMIN_GRANT_ERROR_CODES.superAdminRequired
          && code !== ADMIN_GRANT_ERROR_CODES.requestNotPending) {
        throw error;
      }
      return await this.admin.getContentAccessRequest(id);
    }
  }

  async listContentAccessRequests(query: AdminContentRequestQuery = {})
      : Promise<AdminContentRequest[]> {
    this.#requireAdmin();
    if (query.ids !== undefined && query.ids.length > ADMIN_LIST_MAX_LIMIT) {
      throw new TypeError(`At most ${ADMIN_LIST_MAX_LIMIT} request ids can be listed at once.`);
    }
    return await this.admin.listContentAccessRequests(query);
  }

  async getContentAccessRequest(requestId: string): Promise<AdminContentRequest> {
    this.#requireAdmin();
    return await this.admin.getContentAccessRequest(requestId);
  }

  async approveContentAccess(requestId: string): Promise<AdminContentRequest> {
    return await this.#approve(requestId, false);
  }

  // Approves the pending request `requestId`, of the kind `transfer` says.
  async #approve(requestId: string, transfer: boolean): Promise<AdminContentRequest> {
    this.#requireAdmin();
    // Checked here too, so that an AdminSettings or a workspace still on an older version, which
    // took any admin but the requester, is never asked by an admin who is not a super admin.
    if (!isSuperAdmin(this.env, this.adminUserId)) {
      throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.superAdminRequired);
    }
    // Checked here too, as the writes switch is before a workspace is written to: an
    // AdminSettings or a workspace still on a version that had writes on is never asked.
    if (transfer && !adminWorkspaceWritesEnabled(this.env)) {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.writesOff);
    }
    // A claim spends the request, so the claim and the grant it asks for both go on even if this
    // client hangs up: the session's Worker is otherwise free to drop work nobody is waiting for.
    // The caller hears of a refused claim, so waitUntil() is not also handed the rejection.
    let claim = transfer
        ? this.admin.claimTransfer(requestId, this.#grantActor())
        : this.admin.claimContentAccess(requestId, this.#grantActor());
    let settled = claim.then(claimed => this.#grantContent(claimed));
    this.ctx.waitUntil(settled.catch(() => {}));
    return await settled;
  }

  // Has the workspace give the grant a claimed request asks for, or change hands as a claimed
  // transfer asks, and stores what came of it. The one caller of
  // OverseerDurableObject.grantAdminContent() and of its transferOwnership(), reached only once
  // AdminSettings has claimed the request for a super admin. The workspace is asked once: a
  // call whose answer is lost is failed by the next sweep, never asked again.
  async #grantContent(request: AdminContentRequest): Promise<AdminContentRequest> {
    let workspace = this.overseers.idFromString(request.workspaceId);
    let result: ApprovalAnswer;
    try {
      let call = {
        requestId: request.id, requestedBy: request.requestedBy, reason: request.reason,
        workspaceOwner: request.workspaceOwner, ...this.#grantActor(),
      };
      let { transfer } = request;
      result = transfer
          ? await this.overseers.get(workspace).transferOwnership(
              { ...call, transfer, approvedAt: request.resolvedAt ?? new Date() })
          : await this.overseers.get(workspace).grantAdminContent(call);
    } catch (error) {
      await this.#dropIfMissing(workspace, error);
      // A reset or a lost connection can reach this after the workspace committed the grant, so
      // the outcome is unknown, as the sweep says of an answer that never came; anything else is
      // the workspace's refusal.
      let lost = isDoResetError(error);
      logger.warn(lost ? "an approved content access request's answer was lost"
          : "an approved content access request gave no grant", {
        event: lost ? "admin.grant.answer_lost" : "admin.grant.failed", error,
      });
      result = { error: lost ? GRANT_ANSWER_LOST
          : error instanceof Error ? error.message : String(error) };
    }
    // Idempotent, so it is asked again on a fresh stub when the first was reset, and the workspace
    // is not: a grant it confirmed must not be lost to a reset of the store that records it.
    return await retryOnDoReset(
        () => this.ctx.exports.AdminSettings.getByName("").settleContentAccess(request.id, result),
        logger);
  }

  async denyContentAccess(requestId: string): Promise<void> {
    this.#requireAdmin();
    await this.admin.denyContentAccess(requestId, this.#grantActor());
  }

  // --- Ownership transfer ---

  async requestOwnershipTransfer(workspaceId: string, newOwner: string, keepPreviousOwner: boolean,
      reason: string, expectedOwner?: string): Promise<AdminContentRequest> {
    this.#requireAdmin();
    reason = validateAdminAccessReason(reason);
    let id: DurableObjectId;
    try {
      id = this.overseers.idFromString(workspaceId);
    } catch {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound);
    }
    // The approval and the workspace check the switch again.
    if (!adminWorkspaceWritesEnabled(this.env)) {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.writesOff);
    }

    // As for a content access request, the workspace is never reached: its title and owner are
    // the directory's. The new owner's account says who they are, by the id it holds, and an id
    // too long for a record to keep whole names no one.
    let listing = await this.#directoryListing(id.toString());
    if (!listing.ownerId) throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.workspaceUnlisted);
    if (expectedOwner !== undefined && expectedOwner !== listing.ownerId) {
      throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.workspaceChanged);
    }
    let profile = newOwner.length > MAX_ADMIN_AUDIT_ARG_LENGTH ? null
        : await this.users.get(this.users.idFromName(newOwner)).whoamiIfExists();
    if (!profile || profile.id.length > MAX_ADMIN_AUDIT_ARG_LENGTH) {
      throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.newOwnerNotFound);
    }
    if (profile.id === listing.ownerId) {
      throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.alreadyOwner);
    }
    let requestedAt = new Date();
    return await this.#storeRequest({
      id: crypto.randomUUID(), workspaceId: id.toString(),
      transfer: { newOwner: profile.id, keepPreviousOwner },
      workspaceTitle: cutAdminAuditText(listing.title, MAX_ADMIN_AUDIT_ARG_LENGTH),
      workspaceOwner: auditOwnerId(listing.ownerId), reason, requestedBy: this.adminUserId,
      via: this.via, requestedAt,
      expiresAt: new Date(requestedAt.getTime() + ADMIN_CONTENT_REQUEST_LIFETIME_SECONDS * 1000),
      state: "pending",
    });
  }

  async approveOwnershipTransfer(requestId: string): Promise<AdminContentRequest> {
    return await this.#approve(requestId, true);
  }

  async denyOwnershipTransfer(requestId: string): Promise<void> {
    this.#requireAdmin();
    await this.admin.denyTransfer(requestId, this.#grantActor());
  }

  /** Asks only for an admin, whatever the access level: ending a grant only takes access away.
   * Nothing is appended here: the workspace records the ending before it ends the grant. */
  async endWorkspaceGrant(workspaceId: string, grantId: string, reason: string): Promise<void> {
    this.#requireAdmin();
    reason = validateAdminAccessReason(reason);
    let id: DurableObjectId;
    try {
      id = this.overseers.idFromString(workspaceId);
    } catch {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound);
    }
    try {
      await this.overseers.get(id).endAdminGrant(this.#grantActor(), grantId, reason);
    } catch (error) {
      await this.#dropIfMissing(id, error);
      throw error;
    }
  }

  // --- Feedback reports ---
  //
  // Each asks only for an admin, on every call. None appends to the audit log: a report is
  // written to admins, and its thread is its own record of who did what, when and how. The store
  // holds the images, and its stream is returned as it is.

  // The caller as a thread names them: their account's profile, with a neutral name in place of
  // one that is their id (no profile, or a password account's name left as its username). A
  // reporter reads the name and never the id, and an admin's id can be their email address.
  async #profile(): Promise<AiChatAuthorInfo> {
    let profile = await this.users.getByName(this.adminUserId).whoamiIfExists();
    if (profile === null) return { type: "user", id: this.adminUserId, name: "Deployment admin" };
    return profile.name.trim().toLowerCase() === this.adminUserId.toLowerCase()
        ? { ...profile, name: "Deployment admin" } : profile;
  }

  // What a write to a feedback report passes after its other arguments: the workspace that holds
  // the admin connection, for one made through it, and nothing for a person's, which reaches the
  // store as it did before the connection could write.
  #agentArg(): [AdminAgentOrigin] | [] {
    return this.#agent.agent ? [this.#agent.agent] : [];
  }

  async whoami(): Promise<NamedUser> {
    this.#requireAdmin();
    return namedUser(await this.#profile());
  }

  // The deployment's feedback reports, refused `off` while it takes none: every method here but
  // whoami() reaches them through this, before it reads a profile or a report.
  #reports(): DurableObjectStub<FeedbackReportsDurableObject> {
    if (!feedbackReportsEnabled(this.env)) throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.off);
    return this.feedbackReports.getByName("");
  }

  async listFeedbackReports(options: AdminFeedbackReportQuery = {}): Promise<AdminFeedbackReportPage> {
    this.#requireAdmin();
    let limit = adminListLimit(options.limit);
    let { status, priority, unprioritized, reporter, workspace, assignee, unassigned, cursor } =
        options;
    return await this.#reports().list({
      status, priority, unprioritized, reporter, workspace, assignee, unassigned, cursor, limit,
    });
  }

  async getFeedbackReport(reportId: string)
      : Promise<AdminFeedbackReport & { entries: FeedbackReportEntry[] }> {
    this.#requireAdmin();
    return await this.#reports().get(reportId);
  }

  async addFeedbackReportEntry(reportId: string, text: string,
      visibility: FeedbackReportEntry["visibility"]): Promise<FeedbackReportEntry> {
    this.#requireAdmin();
    return await this.#reports().addEntry(
        await this.#profile(), this.via, reportId, text, visibility, ...this.#agentArg());
  }

  async setFeedbackReportStatus(reportId: string, status: FeedbackReportStatus): Promise<void> {
    this.#requireAdmin();
    await this.#reports().setStatus(
        await this.#profile(), this.via, reportId, status, ...this.#agentArg());
  }

  async claimFeedbackReport(reportId: string, options: FeedbackReportClaimOptions = {}): Promise<void> {
    this.#requireAdmin();
    await this.#reports().claim(
        await this.#profile(), this.via, reportId, options.takeOverFrom, ...this.#agentArg());
  }

  async releaseFeedbackReport(reportId: string): Promise<void> {
    this.#requireAdmin();
    await this.#reports().release(await this.#profile(), this.via, reportId, ...this.#agentArg());
  }

  async setFeedbackReportLinks(reportId: string, links: string[]): Promise<void> {
    this.#requireAdmin();
    await this.#reports().setLinks(reportId, links);
  }

  async setFeedbackReportPriority(reportId: string, priority: FeedbackReportPriority | null)
      : Promise<void> {
    this.#requireAdmin();
    await this.#reports().setPriority(reportId, priority);
  }

  async readFeedbackReportImage(reportId: string, imageId: string)
      : Promise<ReadableStream<Uint8Array>> {
    this.#requireAdmin();
    return await this.#reports().readImage(reportId, imageId);
  }
}
