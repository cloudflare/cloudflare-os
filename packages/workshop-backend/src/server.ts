import { RpcStub, RpcTarget, newHttpBatchRpcResponse, newWebSocketRpcSession, RpcSessionOptions } from "capnweb";
import { validateRpc } from "capnweb-validate";
import type { JWTPayload } from "jose";
import { PublicApi, ROUTER_TAG_PROBE_PATH, VERSION_PATH, AuthenticatedApi, Overseer, WorkspaceMetadataWithTimestamps, AiChatAuthorInfo, RedactedAiModelConfig, AiGatewayInfo, ModelKind, ConnectedAccountsSubscriber, ConnectedAccountsFilter, GatekeeperVendorFilter, ObserverConfigCallback, BlueprintLibrarySummary, BlueprintPublicInfo, BlueprintUserSummary, BlueprintBindingAssignment, AgentSpawnerConfig, WorkpieceId, BLUEPRINT_SCREENSHOT_PATH_PREFIX, BLUEPRINT_SCREENSHOT_R2_PREFIX, blueprintScreenshotUrl, ServerConfig, CloudflareUsageInfo, CloudflareAccountOption, LoginAttempt, GatekeeperAppInfo, AdminApi, GatekeeperVendorInfo, OutputFormatOffer, ListOutputsResult, UserDirectoryRecord, createOpenWorkspaceError, getOpenWorkspaceErrorCode, OPEN_WORKSPACE_ERROR_CODES, AUTH_ERROR_CODES, createAuthError, ConnectFlowStart, NotificationSubscriber, NotificationMute, WebPushSubscription, type UnreadStateSubscriber, AdminVia, type AdminAccessGrant, type FeedbackReportEntry, type FeedbackReportImage, type FeedbackReportInput, type OwnFeedbackReport, type OwnFeedbackReportPage, FEEDBACK_REPORT_ERROR_CODES, createFeedbackReportError } from '@gadgets/workshop-shared/api';
import { NEXT_UI_VARIANT, UI_VARIANT_COOKIE, type UiFeatureFlags } from "@gadgets/workshop-shared/feature-flags";
import { MAX_OUTPUT_THUMBNAIL_TARGETS, type OutputsSubscriber, type OutputThumbnailStatus, type OutputThumbnailTarget, type OwnBlueprintsSubscriber, type UnreadStateScope, type UserPreferencesUpdate, type UserPreferencesSubscriber, type WorkspaceHooksSubscriber, type WorkspaceSummarySubscriber, type WorkspacesSubscriber } from "@gadgets/workshop-shared/api";
import { backendVersion, getServerConfig } from "./deployment-config.js";
import { isDeploymentAdmin, isPasswordAuthEnabled, getAuthGatekeeperAllowlist } from "./auth/config.js";
import { getAuthVendorBinding } from "./auth/auth-vendors.js";
import { getUsageInfo } from "./ai-gateway-billing/limits/usage-checker.js";
import { listConnectedAccounts, selectAccount } from "./ai-gateway-billing/cloudflare/connection-service.js";
import { PendingLogin, LoginConnectCallbackImpl, EXPIRED_MESSAGE } from "./auth/login-flow.js";
import { hashPresentedSecret, newSecretToken } from "./connect-handoff.js";
import { deploymentOutputForBlueprint, listFormatOffers, readAdminConfig } from "./admin-config.js";

// Re-export the optional-feature Durable Objects + entrypoints so they can be bound in wrangler.
export { PendingLogin, LoginConnectCallbackImpl };
import { GatekeeperUiFrame, GatekeeperUserSelection } from "@gadgets/workshop-shared/gatekeeper";
import { DecisionModelGatekeeper, LanguageModelGatekeeper } from "./ai-models";
import { getGatewayModels } from "./ai-gateway.js";
import { AdminSettings, AdminApiImpl } from "./admin-settings.js";
import { blueprintContentKey, buildBlueprintArchiveStream, sanitizeBlueprintOutput, parseBlueprintArchive, randomBlueprintId } from "./blueprint-archive.js";
import { BlueprintKvRecord, listFeaturedBlueprintsFromKv, readBlueprintKvRecord } from "./storage-schema/blueprints-kv.js";
import { GatekeeperConnectCallbackImpl, GatekeeperUserSelectionExchangeImpl, normalizeUsername, UserDurableObject, CLOUDFLARE_VENDOR_ID } from "./user";
import { OverseerDurableObject, GatekeeperLoopback, CodeModeTailLoopback, AgentSpawnerGatekeeper, GatekeeperHookLoopback, GadgetTailLoopback, AgentSelfLoopback } from "./overseer";
import { FetchLoopback } from "./fetch-loopback";
import { UserDirectoryDurableObject } from "./user-directory.js";
import { AdminAuditDurableObject } from "./admin-audit.js";
import { FeedbackReportsDurableObject } from "./feedback-reports.js";
import {
  EAGER_DEMAND_LEASE_TTL_MS,
  readOutputThumbnail,
  ThumbnailPoolDurableObject,
} from "./thumbnails.js";
import { feedbackReportsEnabled } from "./admin-access.js";
import { RpcStub as NativeRpcStub } from "cloudflare:workers";
import { recordAnalytics } from "./analytics";
import { handleClientErrorRequest } from "./client-errors.js";
import { verifyCfAccessJwt } from "./access.js";
import { resolveUiFeatureFlags } from "./feature-flags";
import { serveSiteLogo, SITE_LOGO_PATH } from "./site-logo.js";
import { createWorkshopLogger } from "./observability";
import { deployServiceInstall, routerVersionTag } from "./deployment-updates.js";
import { retryOnDoReset, wrapDoStubForTelemetry } from "./do-retry";
import { deviceSessionCallback } from "./auth/device-session-callback.js";
import { serveWorkshopPage } from "./ui-variant.js";

const logger = createWorkshopLogger("workshop.server");

// Set once we've asked the AdminSettings DO to install the bundled blueprints (see the
// fetch handler), so later requests skip the call. The DO holds the real answer.
let bundledBlueprintInstallStarted = false;

// The router version tag this isolate last reported to the AdminSettings DO, when, and the report
// itself, settling once the DO has recorded it (see the fetch handler), so a request repeating the
// tag skips the call. The DO keeps whichever report reaches it last, from any isolate, so a repeat
// is skipped only for ROUTER_TAG_REPORT_INTERVAL_MS: then this isolate reports again, replacing an
// older tag another isolate's late report stored.
let routerTagReport: { tag: string, at: number, recorded: Promise<void> } | undefined;
const ROUTER_TAG_REPORT_INTERVAL_MS = 60_000;

const USER_SEARCH_POLICY_CACHE_TTL_MS = 30_000;

function publicBlueprintInfo(id: string, metadata: BlueprintPublicInfo['metadata']): BlueprintPublicInfo {
  return {
    id,
    metadata,
    screenshotUrl: blueprintScreenshotUrl(id, metadata),
  };
}

// Re-export entrypoint types from ai-models.ts.
export { DecisionModelGatekeeper, LanguageModelGatekeeper };

// Re-export entrypoint types from admin-settings.ts.
export { AdminSettings };

// Re-export the deployment-wide user directory Durable Object.
export { UserDirectoryDurableObject };

// Re-export the deployment-wide admin audit log Durable Object.
export { AdminAuditDurableObject };

// Re-export the deployment-wide feedback report store Durable Object.
export { FeedbackReportsDurableObject };

// Re-export the deployment-wide pack-first Chromium thumbnail pool Durable Object.
export { ThumbnailPoolDurableObject };

// Re-export entrypoint types from user.ts.
export { UserDurableObject, GatekeeperConnectCallbackImpl, GatekeeperUserSelectionExchangeImpl };

// Re-export entrypoint types from overseer.ts.
export { OverseerDurableObject, GatekeeperLoopback, GatekeeperHookLoopback,
    CodeModeTailLoopback, AgentSpawnerGatekeeper, GadgetTailLoopback,
    AgentSelfLoopback };

// Re-export the loopback that applies the workspace's fetch policy.
export { FetchLoopback };

// Re-export the verifier the Workshop mints for its built-in connections' observers.
export { KernelObserverVerifier } from "./observer-ledger";

// Re-export the built-in admin connection's facet.
export { AdminGatekeeper, AdminReportHookController } from "./admin-gatekeeper";

// Declare optional environment variables here since they may be omitted from wrangler.jsonc.
type Env = Cloudflare.Env & {
  // Set these if using Cloudflare Access for authentication, otherwise username/password is used.
  CF_ACCESS_AUD?: string,  // audience
  CF_ACCESS_ISS?: string,  // team URL, i.e. https://<team>.cloudflareaccess.com
  DEV?: boolean;
  FLAGS?: Flagship;
  // Bound only where the backend serves the Workshop's pages itself rather than behind the router.
  ASSETS?: Fetcher;
}

// The User-Agent `cf-os api` (packages/api-cli) sends: `cf-os-api/<version>`.
const CF_OS_CLI_USER_AGENT = /^cf-os-api\//;

const CLI_ADMINS_ONLY =
    "On this deployment the cf-os CLI is limited to deployment admins (anything goes on a local dev server).";

// =======================================================================================

@validateRpc()
class AuthenticatedApiImpl extends RpcTarget implements AuthenticatedApi {
  constructor(private ctx: ExecutionContext, private env: Env,
      userId: DurableObjectId,
      private abortSession: (reason: Error) => void,
      private via: Exclude<AdminVia, "gatekeeper">,
      private accessSession?: { jwt: string; expiresAt: number },
      isNextUi = false) {
    super();

    this.#userId = userId;
    this.overseers = this.ctx.exports.OverseerDurableObject;
    this.users = this.ctx.exports.UserDurableObject;

    // When the browser connects from the reworked UI (cfos-ui=next) and the deployment enables it,
    // stamp the account-level demand lease so brand-new gadgets capture eagerly on mergeChanges.
    if (isNextUi) {
      let profileId = userId.name;
      if (profileId) {
        this.ctx.waitUntil((async () => {
          let flags = await resolveUiFeatureFlags(this.env, profileId)
            .catch(() => ({ "workshop-frontend-experimental": false }));
          if (flags["workshop-frontend-experimental"] || this.env.DEV) {
            await this.#user.recordThumbnailDemand(Date.now() + EAGER_DEMAND_LEASE_TTL_MS);
          }
        })().catch(() => {}));
      }
    }
  }

  private overseers: DurableObjectNamespace<OverseerDurableObject>;
  private users: DurableObjectNamespace<UserDurableObject>;

  #userId: DurableObjectId;
  #userSearchPolicyCache?: { expiresAt: number; promise: Promise<boolean> };

  #userSearchEnabled(): Promise<boolean> {
    let cached = this.#userSearchPolicyCache;
    if (cached && Date.now() < cached.expiresAt) return cached.promise;

    let promise = readAdminConfig(this.env).then(config => config.userSearchEnabled);
    let next = { expiresAt: Date.now() + USER_SEARCH_POLICY_CACHE_TTL_MS, promise };
    this.#userSearchPolicyCache = next;
    promise.catch(() => {
      if (this.#userSearchPolicyCache === next) this.#userSearchPolicyCache = undefined;
    });
    return promise;
  }

  // Get a stub pointing at the user DO. We create a new stub for every request so that we don't
  // have to worry about detecting when a stub has become broken.
  get #user(): DurableObjectStub<UserDurableObject> {
    return wrapDoStubForTelemetry(this.users.get(this.#userId));
  }

  // The deployment's feedback reports. A new stub for every request, as for the user DO. Refused
  // `off` while the deployment takes none: every report method reaches the store through here.
  get #feedbackReports(): DurableObjectStub<FeedbackReportsDurableObject> {
    if (!feedbackReportsEnabled(this.env)) throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.off);
    return this.ctx.exports.FeedbackReportsDurableObject.getByName("");
  }

  #isAdmin(): boolean {
    let name = this.#userId.name;
    return !!name && isDeploymentAdmin(this.env, name);
  }

  whoami(): Promise<AiChatAuthorInfo> {
    // Pure-read delegations retry once across a user-DO reset (see retryOnDoReset); writes never do.
    return retryOnDoReset(() => this.#user.whoami());
  }
  async beginDeviceSessionHandoff(publicKey: string, state: string) {
    if (this.accessSession?.expiresAt !== undefined &&
        this.accessSession.expiresAt <= Date.now()) {
      throw new Error("The Access session has expired. Sign in again before connecting the app.");
    }
    const result = await this.#user.stageDeviceSessionHandoff(
        publicKey, state, this.accessSession?.jwt);
    return result;
  }
  setOwnDisplayName(name: string): Promise<void> {
    return this.#user.setOwnDisplayName(name);
  }
  setOwnCommitEmail(email: string | null): Promise<void> {
    return this.#user.setOwnCommitEmail(email);
  }
  async searchUsers(query: string, excludeIds: string[]): Promise<UserDirectoryRecord[]> {
    if (!(await this.#userSearchEnabled())) return [];
    return retryOnDoReset(() => this.ctx.exports.UserDirectoryDurableObject.getByName("")
        .searchUsers(query, [this.#userId.name!, ...excludeIds]));
  }
  changePassword(oldHash: Uint8Array, newHash: Uint8Array): Promise<void> {
    return this.#user.changePassword(oldHash, newHash);
  }
  hasPasswordLogin(): Promise<boolean> {
    return retryOnDoReset(() => this.#user.hasPasswordLogin());
  }
  listModels(kind?: ModelKind): Promise<AiChatAuthorInfo[]> {
    return retryOnDoReset(() => this.#user.listModels(kind));
  }
  addModel(profile: AiChatAuthorInfo, config: RedactedAiModelConfig,
           copySecretsFrom?: string): Promise<void> {
    return this.#user.addModel(profile, config, copySecretsFrom);
  }
  getModelConfig(id: string): Promise<{profile: AiChatAuthorInfo, config: RedactedAiModelConfig}> {
    return retryOnDoReset(() => this.#user.getModelConfig(id));
  }
  updateModel(profile: AiChatAuthorInfo, config: RedactedAiModelConfig): Promise<void> {
    return this.#user.updateModel(profile, config);
  }
  deleteModel(id: string): Promise<void> {
    return this.#user.deleteModel(id);
  }
  setQuickModel(id: string | null): Promise<void> {
    return this.#user.setQuickModel(id);
  }
  getQuickModel(): Promise<null | string> {
    return retryOnDoReset(() => this.#user.getQuickModel());
  }

  registerNotificationDevice(registration: string | WebPushSubscription): Promise<void> {
    return this.#user.registerNotificationDevice(registration);
  }

  registerAuthorizedNotificationDevice(deviceRegistrationId: string): Promise<void> {
    return this.#user.registerAuthorizedNotificationDevice(deviceRegistrationId);
  }

  authorizeNotificationDevice(): Promise<string> {
    return this.#user.authorizeNotificationDevice();
  }

  subscribeToNotifications(
      subscriber: RpcStub<NotificationSubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToNotifications(subscriber);
  }

  setWorkspaceNotificationMute(workspaceId: string, mute: NotificationMute | null): Promise<void> {
    return this.#user.setWorkspaceNotificationMute(workspaceId, mute);
  }

  getUnreadThreads() {
    return retryOnDoReset(() => this.#user.getUnreadThreads());
  }

  getWorkspaceUnreadState(workspaceId: string) {
    return retryOnDoReset(() => this.#user.getWorkspaceUnreadState(workspaceId));
  }

  getUnreadSummary() {
    return retryOnDoReset(() => this.#user.getUnreadSummary());
  }

  updatePreferences(update: UserPreferencesUpdate): Promise<void> {
    return retryOnDoReset(() => this.#user.updatePreferences(update));
  }

  subscribeToPreferences(subscriber: RpcStub<UserPreferencesSubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToPreferences(subscriber);
  }

  subscribeToUnreadState(scope: UnreadStateScope,
      subscriber: RpcStub<UnreadStateSubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToUnreadState(scope, subscriber);
  }

  markWorkspaceRead(workspaceId: string): Promise<void> {
    return retryOnDoReset(() => this.#user.markWorkspaceRead(workspaceId));
  }

  markAllRead(): Promise<void> {
    return retryOnDoReset(() => this.#user.markAllRead());
  }

  getPreferredModel(): Promise<string | null> {
    return retryOnDoReset(() => this.#user.getPreferredModel());
  }
  setPreferredModel(id: string | null): Promise<void> {
    return this.#user.setPreferredModel(id);
  }
  isOnboardingCompleted(): Promise<boolean> {
    return retryOnDoReset(() => this.#user.isOnboardingCompleted());
  }
  completeOnboarding(): Promise<void> {
    return this.#user.completeOnboarding();
  }

  getCloudflareUsage(): Promise<CloudflareUsageInfo> {
    return getUsageInfo(this.env, this.#user);
  }

  listCloudflareAccounts(): Promise<CloudflareAccountOption[]> {
    return listConnectedAccounts(this.env, this.#user);
  }

  selectCloudflareAccount(accountId: string): Promise<void> {
    return selectAccount(this.env, this.#user, accountId);
  }

  async setAvatar(data: Uint8Array | null): Promise<void> {
    if (data) {
      if (data.byteLength > 100 * 1024) {
        throw new Error("Avatar too large (max 100 KB)");
      }
      // Verify the data starts with a known image magic-byte header.
      let isJpeg = data[0] === 0xFF && data[1] === 0xD8 && data[2] === 0xFF;
      let isPng = data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4E && data[3] === 0x47;
      if (!isJpeg && !isPng) {
        throw new Error("Avatar must be a JPEG or PNG image");
      }
    }
    // Avatar data lives in KV (global), not the user's DO storage, so we
    // read/write it directly here to avoid routing through the DO location.
    let userId = this.#userId.name!;
    if (data) {
      await this.env.AVATARS.put(userId, data);
    } else {
      await this.env.AVATARS.delete(userId);
    }
  }
  async getAvatar(userId: string): Promise<Uint8Array | null> {
    let result = await this.env.AVATARS.get(userId, "arrayBuffer");
    if (!result) return null;
    return new Uint8Array(result);
  }

  async getAiConfig(): Promise<AiGatewayInfo> {
    let models = await getGatewayModels(this.env);
    if (models) {
      return {
        enabled: true,
        enabledProviders: models.addableProviders,
        builtInModelIds: models.all.map(model => model.id),
        userModelsEnabled: models.userModels,
      };
    } else {
      return { enabled: false };
    }
  }

  getUiFeatureFlags(): Promise<UiFeatureFlags> {
    return resolveUiFeatureFlags(this.env, this.#userId.name!);
  }

  async #openWorkspaceInternal(id: string, shareKey?: string,
                            configureObservers?: RpcStub<ObserverConfigCallback>)
      : Promise<NativeRpcStub<Overseer>> {
    let userId = this.#userId.toString();
    let profileId = this.#userId.name!;
    let overseerId;
    try {
      overseerId = this.overseers.idFromString(id);
    } catch {
      throw createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
    }
    let overseer = this.overseers.get(overseerId);

    // HACK: Detect loss of the connection to the DO by:
    // - Pass a callback to overseer.open() which it should call when the session is disposed.
    // - Detect if the callback itself is disposed before being called, suggesting the connection
    //   was lost.
    // If the connection is lost, we abort this I/O context, which kills the WebSocket from the
    // client, forcing it to engage its reconnect logic, which should recover.
    // TODO: Implement onRpcBroken() in the built-in RPC system, matching Cap'n Web, and use that
    //   instead.
    // TODO: Consider how to reconnect to one DO without resetting the whole WebSocket. Probably
    //   needs new code on the client side. However, typically a client only ever opens one
    //   gadget at a time (since each tab is a separate client), so it's probably fine for now.
    let closed = false;
    let started = false;
    let notifyClosed = () => {
      closed = true;
    };
    (notifyClosed as any)[Symbol.dispose] = () => {
      if (started && !closed) {
        // this.ctx.abort() would be nicer here, but it is still marked experimental in the
        // workers runtime.
        this.abortSession(new Error(`lost connection to workspace DO (gadget ${id})`));
      }
    }

    let result;
    try {
      result = await overseer.open(userId, profileId, notifyClosed, shareKey, configureObservers);
    } catch (err) {
      // A denial proves this user's listing for the workspace is stale: revocation tries to drop it
      // (refreshAffectedCollaboratorListings), but that push is best-effort. Only catches entries
      // they click; others stay frozen at revocation, as a disconnected collaborator gets no pushes.
      if (getOpenWorkspaceErrorCode(err) === OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied) {
        await this.#user.forgetSharedWorkspace(id);
      }
      throw err;
    }
    started = true;
    return result;
  }

  async openWorkspace(id: string, shareKey?: string,
                      configureObservers?: RpcStub<ObserverConfigCallback>)
      : Promise<RpcStub<Overseer>> {
    // @ts-expect-error Cap'n Web RPC stubs and native RPC stubs are compatible but the type
    //     system doesn't know this.
    return this.#openWorkspaceInternal(id, shareKey, configureObservers);
  }

  async newWorkspace(): Promise<RpcStub<Overseer>> {
    let id = this.overseers.newUniqueId().toString();
    await this.#user.newWorkspace(id, "Untitled Workspace");
    recordAnalytics(this.ctx, this.env, {
      event_name: "gadget_created",
      user_id: this.#userId.toString(),
      gadget_id: id,
      source: "blank",
    });
    let result = await this.openWorkspace(id);
    if (!result) {
      throw new Error("Open failed despite newly-created workspace?");
    }
    return result;
  }

  async listWorkspaces(): Promise<WorkspaceMetadataWithTimestamps[]> {
    return retryOnDoReset(() => this.#user.listWorkspaces());
  }

  async setWorkspacePinned(workspaceId: string, pinned: boolean): Promise<void> {
    return retryOnDoReset(() => this.#user.updatePinned(workspaceId, pinned));
  }

  subscribeToWorkspaces(subscriber: RpcStub<WorkspacesSubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToWorkspaces(subscriber);
  }

  listOutputs(): Promise<ListOutputsResult> {
    return this.#user.listOutputs();
  }

  subscribeToOutputs(subscriber: RpcStub<OutputsSubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToOutputs(subscriber);
  }

  async resolveOutputThumbnails(targets: OutputThumbnailTarget[]): Promise<OutputThumbnailStatus[]> {
    if (targets.length === 0) return [];
    if (targets.length > MAX_OUTPUT_THUMBNAIL_TARGETS) {
      throw new Error(`resolveOutputThumbnails accepts at most ${MAX_OUTPUT_THUMBNAIL_TARGETS} targets.`);
    }
    let bounded = targets;
    let userId = this.#userId.toString();
    let profileId = this.#userId.name!;

    let uniqueWorkspaces = Array.from(new Set(bounded.map(t => t.workspaceId)));
    let [ownership, flags] = await Promise.all([
      retryOnDoReset(() => this.#user.getWorkspaceOwnership(uniqueWorkspaces)),
      resolveUiFeatureFlags(this.env, profileId).catch(() => ({ "workshop-frontend-experimental": false })),
    ]);
    let touchDemandLease = Boolean(flags["workshop-frontend-experimental"] || this.env.DEV);
    if (touchDemandLease) {
      this.ctx.waitUntil(
        this.#user.recordThumbnailDemand(Date.now() + EAGER_DEMAND_LEASE_TTL_MS).catch(() => {}),
      );
    }

    // Group targets by authorized workspace so each workspace pays at most one DO RPC.
    let byWorkspace = new Map<string, WorkpieceId[]>();
    for (let target of bounded) {
      if (!ownership[target.workspaceId]) continue;
      let ids = byWorkspace.get(target.workspaceId);
      if (!ids) {
        ids = [];
        byWorkspace.set(target.workspaceId, ids);
      }
      if (!ids.includes(target.workpieceId)) ids.push(target.workpieceId);
    }

    let resolved = new Map<string, OutputThumbnailStatus>();
    let failedWorkspaces = new Set<string>();
    let entries = Array.from(byWorkspace.entries());
    let settled = await Promise.allSettled(entries.map(async ([workspaceId, workpieceIds]) => {
      let overseerId: DurableObjectId;
      try {
        overseerId = this.overseers.idFromString(workspaceId);
      } catch {
        return;
      }
      let overseer = this.overseers.get(overseerId);
      // Bound per-workspace resolve wait so one stalled workspace cannot hold up shared
      // revalidation for healthy workspaces in the same batch.
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let statuses: OutputThumbnailStatus[];
      try {
        statuses = await Promise.race([
          overseer.resolveThumbnailsForUser(
            userId,
            profileId,
            workpieceIds,
            { touchDemandLease: touchDemandLease && ownership[workspaceId] === "owned" },
          ),
          new Promise<never>((_, reject) => {
            timeoutTimer = setTimeout(() => reject(new Error("Thumbnail resolve timed out")), 10_000);
          }),
        ]);
      } finally {
        clearTimeout(timeoutTimer);
      }
      for (let status of statuses) {
        resolved.set(`${status.workspaceId}:${status.workpieceId}`, status);
      }
    }));
    for (let i = 0; i < settled.length; i++) {
      let result = settled[i];
      if (result.status === "rejected") {
        failedWorkspaces.add(entries[i][0]);
        logger.warn("failed to resolve thumbnails for workspace", {
          event: "thumbnails.resolve.workspace.failed",
          error: result.reason,
        });
      }
    }

    return bounded.map(target => {
      let status = resolved.get(`${target.workspaceId}:${target.workpieceId}`);
      if (status) return status;
      if (failedWorkspaces.has(target.workspaceId)) {
        return {
          workspaceId: target.workspaceId,
          workpieceId: target.workpieceId,
          pending: true,
          retryAfterMs: 5_000,
        };
      }
      return {
        workspaceId: target.workspaceId,
        workpieceId: target.workpieceId,
      };
    });
  }

  async getOutputThumbnail(
    workspaceId: string,
    workpieceId: WorkpieceId,
    digest: string,
    dark?: boolean,
  ): Promise<Uint8Array | null> {
    // Bound server-side byte read lifetime so stalled Overseer/R2 calls cannot accumulate.
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async (): Promise<Uint8Array | null> => {
          let auth = await retryOnDoReset(() =>
            this.#user.authorizeOutputThumbnailRead(workspaceId, workpieceId, digest));
          if (!auth) return null;

          let key: { captureId: string; hasDark?: true } | null;
          if (auth.kind === "owned") {
            key = auth.captureId ? { captureId: auth.captureId, ...(auth.hasDark ? { hasDark: true } : {}) } : null;
          } else {
            let overseerId: DurableObjectId;
            try {
              overseerId = this.overseers.idFromString(workspaceId);
            } catch {
              return null;
            }
            let overseer = this.overseers.get(overseerId);
            key = await overseer.authorizeSharedThumbnailRead(
              this.#userId.toString(),
              this.#userId.name!,
              workpieceId,
              digest,
            );
          }
          if (!key) return null;
          let bytes = await readOutputThumbnail(
            this.env,
            workspaceId,
            workpieceId,
            key.captureId,
            Boolean(dark && key.hasDark),
          );
          if (!bytes) return null;
          if (auth.kind === "shared") {
            let overseer = this.overseers.get(this.overseers.idFromString(workspaceId));
            let stillAuthorized = await overseer.authorizeSharedThumbnailRead(
              this.#userId.toString(),
              this.#userId.name!,
              workpieceId,
              digest,
            );
            if (!stillAuthorized || stillAuthorized.captureId !== key.captureId) return null;
          }
          return bytes;
        })(),
        new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(() => reject(new Error("Thumbnail read timed out")), 10_000);
        }),
      ]);
    } finally {
      clearTimeout(timeoutTimer);
    }
  }

  subscribeToWorkspaceSummaries(subscriber: RpcStub<WorkspaceSummarySubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToWorkspaceSummaries(subscriber);
  }

  subscribeToWorkspaceHooks(subscriber: RpcStub<WorkspaceHooksSubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToWorkspaceHooks(subscriber);
  }

  async listOutputFormats(): Promise<OutputFormatOffer[]> {
    let offers = await listFormatOffers(this.env, await readAdminConfig(this.env));
    // Neither the agent's hint nor the binding details are part of what a user is offered here.
    return offers.map(({agentHint: _agentHint, bindings: _bindings, ...offer}) => offer);
  }

  listGatekeeperVendors(filter?: GatekeeperVendorFilter): Promise<GatekeeperVendorInfo[]> {
    return retryOnDoReset(() => this.#user.listGatekeeperVendors(filter));
  }

  connectAccount(vendorId: string, resourceTypeIds?: string[]): Promise<ConnectFlowStart> {
    return this.#user.connectAccount(vendorId, resourceTypeIds);
  }

  completeConnectHandoff(ticket: string, nonce: string): Promise<void> {
    return this.#user.completeConnectHandoff(ticket, nonce);
  }

  ensureAccountResources(accountId: number, resourceTypeIds: string[])
      : Promise<ConnectFlowStart | null> {
    return this.#user.ensureAccountResources(accountId, resourceTypeIds);
  }

  listAddableGatekeepers(): Promise<GatekeeperVendorInfo[]> {
    return retryOnDoReset(() => this.#user.listAddableGatekeepers());
  }

  provisionAmbientAccount(vendorId: string): Promise<void> {
    return this.#user.provisionAmbientAccount(vendorId);
  }

  subscribeConnectedAccounts(
      subscriber: RpcStub<ConnectedAccountsSubscriber>, filter?: ConnectedAccountsFilter)
      : Promise<RpcStub<{}>> {
    return this.#user.subscribeConnectedAccounts(subscriber, filter);
  }

  disconnectAccount(accountId: number): Promise<void> {
    return this.#user.disconnectAccount(accountId);
  }

  reconnectAccount(accountId: number): Promise<ConnectFlowStart> {
    return this.#user.reconnectAccount(accountId);
  }

  startResourceConfigurator(
      accountId: number,
      resourceTypeId: string) {
    return this.#user.startResourceConfigurator(accountId, resourceTypeId);
  }

  startCreationConfigurator(accountId: number, resourceTypeId: string, purpose?: "create" | "save") {
    return this.#user.startCreationConfigurator(accountId, resourceTypeId, purpose);
  }

  saveFile(accountId: number, resourceTypeId: string, destination: string, name: string,
      contentType: string, file: ReadableStream<Uint8Array>) {
    return this.#user.saveFile(accountId, resourceTypeId, destination, name, contentType, file);
  }

  async dismissSharedWorkspace(workspaceId: string): Promise<void> {
    return this.#user.forgetSharedWorkspace(workspaceId);
  }

  async listOwnBlueprints(): Promise<BlueprintUserSummary[]> {
    return retryOnDoReset(() => this.#user.listBlueprints());
  }

  async getOwnBlueprint(blueprintId: string): Promise<BlueprintUserSummary | null> {
    return retryOnDoReset(() => this.#user.getBlueprint(blueprintId));
  }

  subscribeToOwnBlueprints(subscriber: RpcStub<OwnBlueprintsSubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToOwnBlueprints(subscriber);
  }

  async listLibraryBlueprints(): Promise<BlueprintLibrarySummary[]> {
    return retryOnDoReset(() => this.#user.listLibraryBlueprints());
  }

  async setBlueprintPinned(blueprintId: string, pinned: boolean): Promise<void> {
    return this.#user.setBlueprintPinned(blueprintId, pinned);
  }

  async isBlueprintPinned(blueprintId: string): Promise<boolean> {
    return retryOnDoReset(() => this.#user.isBlueprintPinned(blueprintId));
  }

  async listFeaturedBlueprints(): Promise<BlueprintPublicInfo[]> {
    return (await listFeaturedBlueprintsFromKv(this.env)).map(
        blueprint => publicBlueprintInfo(blueprint.id, blueprint.metadata));
  }

  async addBlueprintToLibrary(blueprintId: string): Promise<void> {
    return this.#user.addBlueprintToLibrary(blueprintId);
  }

  async removeBlueprintFromLibrary(blueprintId: string): Promise<void> {
    return this.#user.removeBlueprintFromLibrary(blueprintId);
  }

  isBlueprintInLibrary(blueprintId: string): Promise<{ uploaded: boolean } | null> {
    return retryOnDoReset(() => this.#user.isBlueprintInLibrary(blueprintId));
  }

  async importBlueprint(archive: ReadableStream<Uint8Array>): Promise<string> {
    let { metadata, contentLength, content } = await parseBlueprintArchive(archive);
    delete metadata.screenshot;
    let blueprintId = randomBlueprintId();
    let r2Key = blueprintContentKey(blueprintId, metadata);

    try {
      let fixedLengthStream = new FixedLengthStream(contentLength);

      await Promise.all([
        content.pipeTo(fixedLengthStream.writable),
        this.env.BLUEPRINT_CONTENT.put(r2Key, fixedLengthStream.readable),
      ]);

      let kvRecord: BlueprintKvRecord = {
        metadata,
        ownerId: this.#userId.toString(),
      };

      await this.env.BLUEPRINTS.put(blueprintId, JSON.stringify(kvRecord));

      await this.#user.importBlueprint(blueprintId, metadata);

      recordAnalytics(this.ctx, this.env, {
        event_name: "blueprint_imported",
        user_id: this.#userId.toString(),
        blueprint_id: blueprintId,
      });

      return blueprintId;
    } catch (err) {
      // Try to delete what we uploaded, but don't wait for results becasue there's nothing we
      // can do if they fail, and we already have an error to throw.
      this.env.BLUEPRINTS.delete(blueprintId);
      this.env.BLUEPRINT_CONTENT.delete(r2Key);
      throw err;
    }
  }

  async newWorkspaceFromBlueprint(
    blueprintId: string,
    bindings: Record<string, BlueprintBindingAssignment>
  ): Promise<RpcStub<Overseer>> {
    // 1. Read blueprint from KV.
    let kvRecord = await readBlueprintKvRecord(this.env, blueprintId);
    if (!kvRecord) throw new Error("Blueprint not found.");

    // 2. Create new Overseer DO (same as newWorkspace()).
    let id = this.overseers.newUniqueId().toString();
    await this.#user.newWorkspace(id, kvRecord.metadata.title);
    let overseerResult = await this.#openWorkspaceInternal(id);

    // 3. Initialize from the blueprint's code. The Overseer reads it for itself, as the version
    //    this metadata describes, so that it is the code the bindings assigned below belong to.
    let overseerDo = this.overseers.get(this.overseers.idFromString(id));
    await overseerDo.initializeFromBlueprint(blueprintId, kvRecord.metadata,
        deploymentOutputForBlueprint(await readAdminConfig(this.env), blueprintId,
            sanitizeBlueprintOutput(kvRecord.metadata.output)));

    // 4. Create gatekeepers from assignments and bind them into the workspace's (only) gadget.
    let metadata = await overseerResult.getMetadata();
    using gadget = await overseerResult.getGadget(metadata.defaultGadgetId!);

    // Defensively put blueprint bindings into a map (not a raw object) until we've had a chance to
    // validate the names.
    let blueprintBindings = new Map(Object.entries(kvRecord.metadata.bindings));
    let gadgetId = metadata.defaultGadgetId!;

    // Create gatekeepers in two phases: first every non-spawner binding (binding the
    // non-spawnerOnly ones into the gadget, and recording each created gatekeeper's id by
    // binding name), then the agent spawners, whose configs reference the phase-one results
    // symbolically (see SpawnerEnvTarget).
    let createdIds = new Map<string, WorkpieceId>();
    let gkPromises: Promise<void>[] = [];

    for (let [bindingName, assignment] of Object.entries(bindings)) {
      let blueprintBinding = blueprintBindings.get(bindingName);
      if (!blueprintBinding) {
        throw new Error(`Unknown binding name: ${bindingName}`);
      }

      gkPromises.push((async () => {
        let gk;
        if (assignment.type === "gatekeeper") {
          gk = await overseerResult.newGatekeeper(assignment.accountId, assignment.resourceUrl);
          if (!gk) {
            throw new Error(`Failed to create gatekeeper for binding "${bindingName}".`);
          }
        } else if (assignment.type === "aiModel") {
          gk = await overseerResult.newAiModelGatekeeper(assignment.modelId);
        } else {
          return;  // agent spawners are created in phase two
        }
        try {
          let id = await gk.getId();
          createdIds.set(bindingName, id);
          // A spawnerOnly binding exists purely to feed some spawner's env; it is not bound
          // into the gadget itself.
          if (!blueprintBinding.spawnerOnly) {
            await gadget.bind(bindingName, id);
          }
        } finally {
          gk[Symbol.dispose]();
        }
      })());
    }

    await Promise.all(gkPromises);

    // Phase two: agent spawners, with the full AgentSpawnerConfig reconstructed -- displayName
    // from the binding's title, modelId from the assignment, and env resolved against the
    // phase-one gatekeepers and the new gadget.
    for (let [bindingName, assignment] of Object.entries(bindings)) {
      if (assignment.type !== "agentSpawner") continue;
      let blueprintBinding = blueprintBindings.get(bindingName);
      if (blueprintBinding?.type !== "agentSpawner") {
        throw new Error(`Binding "${bindingName}" type mismatch.`);
      }

      let env: Record<string, WorkpieceId> = {};
      for (let [envName, target] of Object.entries(blueprintBinding.env)) {
        if (target.type === "gadget") {
          env[envName] = gadgetId;
        } else {
          let id = createdIds.get(target.name);
          if (id === undefined) {
            throw new Error(`Agent spawner binding "${bindingName}" references binding ` +
                `"${target.name}", which was not assigned.`);
          }
          env[envName] = id;
        }
      }

      let config: AgentSpawnerConfig = {
        displayName: blueprintBinding.title,
        modelId: assignment.modelId,
        env,
      };
      using gk = await overseerResult.newAgentSpawnerGatekeeper(config);
      await gadget.bind(bindingName, await gk.getId());
    }

    recordAnalytics(this.ctx, this.env, {
      event_name: "gadget_created",
      user_id: this.#userId.toString(),
      gadget_id: id,
      blueprint_id: blueprintId,
      source: "blueprint",
    });

    // @ts-expect-error Cap'n Web RPC stubs and native RPC stubs are compatible but the type
    //     system doesn't know this.
    return overseerResult;
  }

  async deleteOrphanedBlueprint(blueprintId: string): Promise<void> {
    return this.#user.deleteOwnedBlueprint(blueprintId);
  }

  // --- Gatekeeper management apps ---

  // The management apps available to the current user: their connected accounts that declare a
  // top-level UI (AccountDescription.providesUi). The app id is the gatekeeper's routing id (its
  // vendor id, e.g. "context"), so each app is hosted at /gatekeepers/<vendorId>. UI-providing
  // accounts are auto-provisioned singletons (one per vendor), so the vendor id identifies them.
  async listGatekeeperApps(): Promise<GatekeeperAppInfo[]> {
    // listProvidedAccounts provisions auto-provisioned accounts first (idempotent), so their apps
    // appear in the nav even before the user opens a gadget — in a single round trip.
    let accounts = await this.#user.listProvidedAccounts(true);
    return accounts
        .filter((account: (typeof accounts)[number]) => account.description.providesUi)
        .map((account: (typeof accounts)[number]) => ({
          id: account.vendorId,
          title: account.description.providesUi!.title,
          icon: account.description.providesUi!.icon,
        }));
  }

  async getGatekeeperApp(vendorId: string): Promise<GatekeeperUiFrame | null> {
    // Self-sufficient: listProvidedAccounts provisions auto-provisioned accounts first (idempotent),
    // so a direct URL load of /gatekeepers/$id works without racing the Header's listGatekeeperApps.
    let user = this.#user;  // one stub for both calls
    let accounts = await user.listProvidedAccounts(true, vendorId);
    let app = accounts.find(account => account.vendorId === vendorId && account.description.providesUi);
    if (!app) return null;
    // isAdmin is supplied fresh per open so admin-gated features reflect the user's current status.
    return user.startAccountAppUi(app.accountId, { isAdmin: this.#isAdmin() });
  }

  async createGatekeeperUserSelection(
      vendorId: string, selectedUserId: string,
  ): Promise<GatekeeperUserSelection | null> {
    let selector = this.#user;
    let accounts = await selector.listProvidedAccounts();
    let app = accounts.find(account => account.vendorId === vendorId && account.description.providesUi);
    if (!app) throw new Error("No such app.");
    return selector.createGatekeeperUserSelection(app.accountId, selectedUserId);
  }

  // --- Feedback reports ---
  //
  // The reporter is always the session's user, by the profile their account gives (whoami()),
  // never an argument: its id is what the store keeps a report under. The store decides who
  // reads what, and holds the images: this Worker reads no byte of an image either way.

  async submitFeedbackReport(report: FeedbackReportInput): Promise<OwnFeedbackReport> {
    // Before the workspace is asked about the report, which #feedbackReports would refuse after.
    if (!feedbackReportsEnabled(this.env)) throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.off);
    let owner = false;
    let { workspaceId, chatId, gadgetId } = report.context ?? {};
    if (workspaceId !== undefined) {
      let id: DurableObjectId;
      try {
        id = this.overseers.idFromString(workspaceId);
      } catch {
        throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.contextNotFound);
      }
      // The workspace says whether the reporter can open what the report names, and whether
      // they own it: neither is taken on the client's word.
      ({ owner } = await this.overseers.get(id).feedbackReportContext(
          this.#userId.toString(), { chatId, gadgetId }));
      // Kept as the workspace names itself, which is what a grant given with the report names.
      report = { ...report, context: { ...report.context, workspaceId: id.toString() } };
    }
    return await this.#feedbackReports.submit(await this.whoami(), report, owner);
  }

  async addFeedbackReportImage(reportId: string, image: ReadableStream<Uint8Array>,
      byteLength: number): Promise<FeedbackReportImage> {
    let { id } = await this.whoami();
    return await this.#feedbackReports.addImage(id, reportId, image, byteLength);
  }

  async listFeedbackReports(cursor?: string): Promise<OwnFeedbackReportPage> {
    let { id } = await this.whoami();
    return await this.#feedbackReports.listOwn(id, cursor);
  }

  async getFeedbackReport(reportId: string)
      : Promise<OwnFeedbackReport & { entries: FeedbackReportEntry[] }> {
    let { id } = await this.whoami();
    return await this.#feedbackReports.getOwn(id, reportId);
  }

  async readFeedbackReportImage(reportId: string, imageId: string)
      : Promise<ReadableStream<Uint8Array>> {
    let { id } = await this.whoami();
    return await this.#feedbackReports.readOwnImage(id, reportId, imageId);
  }

  async replyToFeedbackReport(reportId: string, text: string): Promise<FeedbackReportEntry> {
    return await this.#feedbackReports.reply(await this.whoami(), reportId, text);
  }

  async getUnseenFeedbackReportCount(): Promise<number> {
    let { id } = await this.whoami();
    return await this.#feedbackReports.unseenCount(id);
  }

  async markFeedbackReportSeen(reportId: string): Promise<void> {
    let { id } = await this.whoami();
    await this.#feedbackReports.markSeen(id, reportId);
  }

  // --- Admin access grants ---
  //
  // The caller's own account-wide grant, kept by their user object. Any user may give one: these
  // check no admin status.

  getAccountAdminGrant(): Promise<AdminAccessGrant | null> {
    return retryOnDoReset(() => this.#user.getAccountAdminGrant());
  }

  grantAccountAdminAccess(options?: { reportId?: string }): Promise<AdminAccessGrant> {
    return this.#user.grantAccountAdminAccess(options?.reportId);
  }

  revokeAccountAdminAccess(): Promise<void> {
    return this.#user.revokeAccountAdminAccess();
  }

  // --- Deployment admin ---

  async amIAdmin(): Promise<boolean> {
    return this.#isAdmin();
  }

  async getAdminApi(): Promise<RpcStub<AdminApi> | null> {
    if (!this.#isAdmin()) return null;
    // #isAdmin() guarantees a non-empty user id name. Forwarded to gatekeepers when listing the
    // resource catalog so RBAC-gated ones still surface for this admin.
    let adminUserId = this.#userId.name!;
    // @ts-expect-error Cap'n Web RPC stubs and native RPC targets are compatible but the type
    //     system doesn't know this.
    return new AdminApiImpl(this.ctx, this.env, adminUserId, {via: this.via});
  }
}

async function serveBlueprintScreenshot(env: Env, blueprintId: string): Promise<Response> {
  let object = await env.BLUEPRINT_CONTENT.get(`${BLUEPRINT_SCREENSHOT_R2_PREFIX}${blueprintId}`);
  if (!object) return new Response("Not Found", {status: 404});

  let contentType = object.httpMetadata?.contentType;
  if (contentType !== "image/jpeg" && contentType !== "image/png") {
    contentType = "image/jpeg";
  }

  return new Response(object.body, {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

// Returned by startGatekeeperLogin(). Wraps the PendingLogin DO so the client redeems the login
// result through a capability (this stub) rather than a guessable id — no login id is ever exposed
// to the client. The stub alone is not enough: receive() yields the token only once the popup has
// confirmed the attempt's ticket with the nonce (PublicApi.confirmLogin).
@validateRpc()
class LoginAttemptImpl extends RpcTarget implements LoginAttempt {
  constructor(private pending: DurableObjectStub<PendingLogin>) {
    super();
  }

  async receive(): Promise<string | null> {
    return await this.pending.receive();
  }
}

@validateRpc()
class PublicApiImpl extends RpcTarget implements PublicApi {
  users: DurableObjectNamespace<UserDurableObject>;

  constructor(private ctx: ExecutionContext, private env: Env,
      private abortSession: (reason: Error) => void,
      private accessSession: { payload: JWTPayload; jwt: string } | undefined,
      private cliAdminsOnly: boolean,
      private via: Exclude<AdminVia, "gatekeeper">,
      private isNextUi = false) {
    super();
    this.users = this.ctx.exports.UserDurableObject;
  }

  // With `cliAdminsOnly` (`cf-os api` on a deployment, see the /api route), refuses the call unless
  // it signs in as a deployment admin, `user`. Every method calls it, the sign-ins once they know who
  // signs in, except the steps that only lead to a session token, which `authenticate` redeems.
  #limitCli(user?: DurableObjectId): void {
    let name = user?.name;
    if (this.cliAdminsOnly && !(name && isDeploymentAdmin(this.env, name))) {
      throw new Error(CLI_ADMINS_ONLY);
    }
  }

  async ping(): Promise<void> {
    this.#limitCli();
  }

  async getServerConfig(): Promise<ServerConfig> {
    this.#limitCli();
    return getServerConfig(this.env);
  }

  async startGatekeeperLogin(vendorId: string)
      : Promise<{ url: string; nonce: string; attempt: RpcStub<LoginAttempt> }> {
    if (!getAuthGatekeeperAllowlist(this.env).includes(vendorId)) {
      throw new Error(`Sign-in via "${vendorId}" is not enabled on this deployment.`);
    }
    const vendor = getAuthVendorBinding(this.env, vendorId);
    if (!vendor) throw new Error(`No such auth gatekeeper: ${vendorId}`);
    const desc = await vendor.describe();
    if (!desc.providesAuth) throw new Error(`"${vendorId}" does not provide authentication.`);

    // The PendingLogin DO is the rendezvous between this request, the (separate) OAuth-callback
    // invocation, and the popup's confirmLogin(). Its name is the hash of a secret only the popup
    // will hold, so confirmLogin can address it while the client side holds no id at all; the client
    // redeems through the `attempt` capability.
    const { secret, hash } = await newSecretToken();
    const pendingId = this.ctx.exports.PendingLogin.idFromName(hash);
    const pending = this.ctx.exports.PendingLogin.get(pendingId);
    // Mark the attempt as started before the gatekeeper can deliver to it, so receive() answers null
    // while it is still running instead of reporting it expired.
    await pending.begin();
    const callback = this.ctx.exports.LoginConnectCallbackImpl(
        { props: { pendingId: pendingId.toString(), vendorId } });
    // For most providers, sign-in needs only minimal scopes to verify the user's email (the grant is
    // transient); capability scopes are requested later via an explicit connectAccount. Cloudflare is
    // the exception: signing in with Cloudflare also links AI Gateway billing, so it requests and
    // persists the billing-only scope set up front.
    const options = vendorId === CLOUDFLARE_VENDOR_ID
      ? { scopes: "full" as const, resourceUrlPatterns: [] }
      : { scopes: "auth" as const };
    const { url } = await vendor.connectAccount(callback, options);
    // @ts-expect-error Cap'n Web RPC stubs and native RPC targets are compatible but the type
    //     system doesn't know this.
    return { url, nonce: secret.toHex(), attempt: new LoginAttemptImpl(pending) };
  }

  async confirmLogin(ticket: string, nonce: string): Promise<void> {
    // A nonce naming a DO that never began finds no result there and is refused as expired; reading
    // an empty DO creates nothing. The ticket is checked by confirm() itself.
    const nonceHash = await hashPresentedSecret(nonce);
    if (nonceHash === undefined) throw new Error(EXPIRED_MESSAGE);
    const id = this.ctx.exports.PendingLogin.idFromName(nonceHash);
    await this.ctx.exports.PendingLogin.get(id).confirm(ticket);
  }

  async authenticate(token: string): Promise<AuthenticatedApi> {
    let split = token.split(':');
    if (split.length !== 2) {
      throw createAuthError(AUTH_ERROR_CODES.invalidSessionToken);
    }

    let userId = this.users.idFromName(split[0]);
    await this.users.get(userId).authenticate(split[1]);
    this.#limitCli(userId);
    recordAnalytics(this.ctx, this.env, {
      event_name: "user_authenticated",
      user_id: userId.toString(),
      source: "session_token",
    });
    return new AuthenticatedApiImpl(
      this.ctx, this.env, userId, this.abortSession, this.via, undefined, this.isNextUi);
  }

  async authenticateFromCfAccess(): Promise<AuthenticatedApi> {
    if (!this.accessSession) {
      throw createAuthError(AUTH_ERROR_CODES.notAuthenticatedWithAccess);
    }

    let email = this.accessSession.payload.email as string;
    let userId = this.users.idFromName(email);
    this.#limitCli(userId);
    let signupsEnabled = (await readAdminConfig(this.env)).signupsEnabled;
    let accountCreated =
        await this.users.get(userId).authenticateFromCfAccess(email, signupsEnabled);
    if (accountCreated) {
      recordAnalytics(this.ctx, this.env, {
        event_name: "account_created",
        user_id: userId.toString(),
        source: "cf_access",
      });
    }
    recordAnalytics(this.ctx, this.env, {
      event_name: "user_authenticated",
      user_id: userId.toString(),
      source: "cf_access",
    });
    return new AuthenticatedApiImpl(this.ctx, this.env, userId, this.abortSession, this.via,
        { jwt: this.accessSession.jwt, expiresAt: (this.accessSession.payload.exp ?? 0) * 1000 },
        this.isNextUi);
  }

  async login(username: string, passwordHash: Uint8Array): Promise<string | null> {
    if (this.env.CF_ACCESS_AUD) {
      throw new Error("This deployment requires Cloudflare Access authentication.");
    }
    if (!isPasswordAuthEnabled(this.env)) {
      throw new Error("Password login is disabled on this deployment. Use a sign-in option.");
    }

    username = normalizeUsername(username);

    let id = this.users.idFromName(username);
    let token = await this.users.get(id).login(passwordHash);
    if (!token) return null;

    recordAnalytics(this.ctx, this.env, {
      event_name: "user_authenticated",
      user_id: id.toString(),
      source: "password",
    });

    return `${username}:${token}`;
  }

  async createAccount(username: string, displayName: string, passwordHash: Uint8Array)
      : Promise<string | null> {
    this.#limitCli();
    if (this.env.CF_ACCESS_AUD) {
      throw new Error("This deployment requires Cloudflare Access authentication.");
    }
    if (!isPasswordAuthEnabled(this.env)) {
      throw new Error("Password signup is disabled on this deployment. Use a sign-in option.");
    }
    if (!(await readAdminConfig(this.env)).signupsEnabled) {
      throw new Error("New signups are currently disabled on this deployment.");
    }

    username = normalizeUsername(username);

    let id = this.users.idFromName(username);
    let user = this.users.get(id);

    let token = await user.createAccount(username, displayName, passwordHash);
    if (!token) return null;

    recordAnalytics(this.ctx, this.env, {
      event_name: "account_created",
      user_id: id.toString(),
      source: "password",
    });

    return `${username}:${token}`;
  }

  async getBlueprint(id: string): Promise<BlueprintPublicInfo | null> {
    this.#limitCli();
    let kvRecord = await readBlueprintKvRecord(this.env, id);
    if (!kvRecord) return null;

    return publicBlueprintInfo(id, kvRecord.metadata);
  }

  async downloadBlueprint(id: string): Promise<ReadableStream<Uint8Array>> {
    this.#limitCli();
    let kvRecord = await readBlueprintKvRecord(this.env, id);
    if (!kvRecord) throw new Error("Blueprint not found.");

    let r2Object = await this.env.BLUEPRINT_CONTENT.get(blueprintContentKey(id, kvRecord.metadata));
    if (!r2Object) throw new Error("Blueprint content not found in R2.");

    let metadata = { ...kvRecord.metadata };
    delete metadata.screenshot;

    return buildBlueprintArchiveStream(metadata, r2Object.body, r2Object.size);
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    let url = new URL(req.url);

    // Read on every request, off the critical path: a failure only means the next request reports
    // it again. Only the update status of a deployment the deploy flow installed reads the tag, so
    // any other deployment skips the call. A session's RPCs travel over one WebSocket, so the
    // browser POSTs to ROUTER_TAG_PROBE_PATH before reading the status, which answers once this
    // isolate's report of the tag it carries is recorded, whichever request started that report.
    let routerTag = routerVersionTag(req.headers);
    let now = Date.now();
    if (routerTag !== undefined && deployServiceInstall(env) !== null &&
        (routerTag !== routerTagReport?.tag ||
            now - routerTagReport.at >= ROUTER_TAG_REPORT_INTERVAL_MS)) {
      let recorded = ctx.exports.AdminSettings.getByName("").recordRouterTag(routerTag)
          .catch((err: unknown) => {
            if (routerTagReport === report) routerTagReport = undefined;
            logger.warn("failed to record the router's version tag", {
              event: "deployment.router-tag.record.failed", error: err,
            });
          });
      let report = { tag: routerTag, at: now, recorded };
      routerTagReport = report;
      ctx.waitUntil(recorded);
    }
    if (url.pathname === ROUTER_TAG_PROBE_PATH && req.method === "POST") {
      if (routerTag !== undefined && routerTagReport?.tag === routerTag) {
        await routerTagReport.recorded;
      }
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname === VERSION_PATH && req.method === "GET") {
      return Response.json({ version: backendVersion(env) ?? null },
          { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === SITE_LOGO_PATH) {
      return serveSiteLogo(req, env.BLUEPRINT_CONTENT);
    }

    if (url.pathname.startsWith(BLUEPRINT_SCREENSHOT_PATH_PREFIX)) {
      let blueprintId = url.pathname.slice(BLUEPRINT_SCREENSHOT_PATH_PREFIX.length);
      return serveBlueprintScreenshot(env, blueprintId);
    }

    // Sign-in via authentication gatekeepers happens entirely within each gatekeeper Worker (the
    // OAuth redirect lands on `/gatekeeper/<name>/oauth`); the result is bridged back to the waiting
    // browser via the `attempt` stub from PublicApi.startGatekeeperLogin(). So the backend no longer
    // hosts /auth/* callbacks.

    if (url.pathname === "/api/client-errors") {
      return handleClientErrorRequest(req, env, ctx);
    }

    if (url.pathname === "/api/device-session/callback") {
      let expectedUserDoId: string | undefined;
      if (env.CF_ACCESS_AUD) {
        const payload = await verifyCfAccessJwt(req, env);
        if (typeof payload?.email !== "string" || payload.email.length === 0) {
          return new Response("Invalid CF access JWT.", {
            status: 403,
            headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
          });
        }
        expectedUserDoId = ctx.exports.UserDurableObject.idFromName(payload.email).toString();
      }
      return deviceSessionCallback(req, async (userDoId, state, ticket) => {
        let id: DurableObjectId;
        try {
          id = ctx.exports.UserDurableObject.idFromString(userDoId);
        } catch {
          return null;
        }
        return await ctx.exports.UserDurableObject.get(id).consumeDeviceSessionHandoff(state, ticket);
      }, expectedUserDoId);
    }

    if (url.pathname === "/api") {
      // Make sure the bundled blueprints are installed. The AdminSettings DO doesn't wake
      // merely because someone deployed, so the install needs a trigger; hanging it off API
      // traffic means a fresh deployment is provisioned by its first visitor. Fire-and-forget,
      // and the DO is idempotent.
      if (!bundledBlueprintInstallStarted) {
        bundledBlueprintInstallStarted = true;
        ctx.waitUntil(ctx.exports.AdminSettings.getByName("").ensureBundledBlueprintsInstalled()
            .then((complete: boolean) => {
              // A partial install resolves rather than throwing, and nothing else will call the DO
              // from here, so clearing this is the whole retry: one bad archive would otherwise
              // leave the deployment half-provisioned for as long as the isolate lives.
              if (!complete) bundledBlueprintInstallStarted = false;
            })
            .catch((err: unknown) => {
              // Likewise let the next request try again. The DO coalesces concurrent callers, so a
              // retry costs one comparison once it succeeds.
              bundledBlueprintInstallStarted = false;
              logger.warn("failed to install bundled blueprints", {
                event: "formats.install.trigger.failed", error: err,
              });
            }));
      }

      let accessSession: { payload: JWTPayload; jwt: string } | undefined;

      if (env.CF_ACCESS_AUD) {
        if (req.headers.get("Origin") !== url.origin) {
          return new Response("Cross-origin API access not allowed.", { status: 403 });
        }

        const payload = await verifyCfAccessJwt(req, env);
        if (!payload) return new Response("Invalid CF access JWT.", { status: 403 });

        if (!payload.email) {
          return new Response("Access JWT didn't specify email address.", { status: 403 });
        }

        accessSession = {
          payload,
          jwt: req.headers.get("cf-access-jwt-assertion")!,
        };
      }

      // HACK: Implement `abortSession` callback by closing the websocket.
      // TODO: When ctx.abort() becomes non-experimental, consider using that instead.
      let abortController = new AbortController();
      let abortSession = (reason: Error) => {
        // Closing the socket fails no invocation, so nothing else logs this.
        logger.warn("aborting api session", { event: "session.abort", error: reason });
        abortController.abort(reason);
      };

      // `cf-os api` names itself in its User-Agent, and on a deployment (any WORKSHOP_ENVIRONMENT
      // but "development" or "test") it may act only as a deployment admin (PublicApiImpl's
      // #limitCli). A speed bump against casual use, not a boundary: a client can send any
      // User-Agent, and the API's own checks authorize. For the same reason the User-Agent only
      // labels admin audit records (AdminVia).
      let local = env.WORKSHOP_ENVIRONMENT === "development" || env.WORKSHOP_ENVIRONMENT === "test";
      let cli = CF_OS_CLI_USER_AGENT.test(req.headers.get("User-Agent") ?? "");
      let nextUiCookie = `${UI_VARIANT_COOKIE}=${NEXT_UI_VARIANT}`;
      let isNextUi = (req.headers.get("Cookie") ?? "").split(";").some(c => c.trim() === nextUiCookie);

      return await newWorkersRpcResponse(req,
          new PublicApiImpl(ctx, env, abortSession, accessSession,
              !local && cli, cli ? "cli" : "api", isNextUi),
          { abortSignal: abortController.signal });
    }

    if (env.ASSETS) return serveWorkshopPage(req, env.ASSETS);
    return new Response("Not Found", {status: 404});
  }
} satisfies ExportedHandler<Env>;

// Extend Cap'n Web's RpcSessionOptions with an AbortSignal.
//
// TODO: Consider adding this feature to Cap'n Web. However, we might not actually need it for
//   long: ctx.abort() will soon be available non-experimentally, in which case we can just use
//   that instead.
type ExtendedRpcSessionOptions = RpcSessionOptions & {
  // Abort WebSocket sessions when this AbortSignal is aborted. (No effect on HTTP batch sessions.)
  abortSignal: AbortSignal;
};

// Clone of newWorkersRpcResponse() from Cap'n Web, except the `options` has been extended with
// `abortSignal`.
async function newWorkersRpcResponse(
    request: Request, localMain: any, options?: ExtendedRpcSessionOptions) {
  if (request.method === "POST") {
    let response = await newHttpBatchRpcResponse(request, localMain, options);
    // Since we're exposing the same API over WebSocket, too, and WebSocket always allows
    // cross-origin requests, the API necessarily must be safe for cross-origin use (e.g. because
    // it uses in-band authorization, as recommended in the readme). So, we might as well allow
    // batch requests to be made cross-origin as well.
    response.headers.set("Access-Control-Allow-Origin", "*");
    return response;
  } else if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    return newWorkersWebSocketRpcResponse(request, localMain, options);
  } else {
    return new Response("This endpoint only accepts POST or WebSocket requests.", { status: 400 });
  }
}

function newWorkersWebSocketRpcResponse(
    request: Request, localMain?: any, options?: ExtendedRpcSessionOptions): Response {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("This endpoint only accepts WebSocket requests.", { status: 400 });
  }

  let pair = new WebSocketPair();
  let server = pair[0];
  server.accept()
  let stub = newWebSocketRpcSession(server, localMain, options);

  // -- ADDED FOR GADGETS --
  if (options?.abortSignal) {
    if (options.abortSignal.aborted) {
      stub[Symbol.dispose]();
    } else {
      options.abortSignal.addEventListener("abort", () => {
        stub[Symbol.dispose]();
      });
    }
  }
  // -- END ADDED FOR GADGETS --

  return new Response(null, {
    status: 101,
    webSocket: pair[1],
  });
}
