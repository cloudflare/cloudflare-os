import { RpcStub } from "capnweb";
import type { BoundHookInfo, ChatReadState, ChatTimelineHead, FrequentVisit, OutputsSubscriber, OwnBlueprintsSubscriber, UnreadStateScope, UnreadStateSubscriber, UserPreferences, UserPreferencesSubscriber, UserPreferencesUpdate, UserUnreadState, UnreadThread, UserUnreadSummary, VisitTarget, WorkpieceId, WorkspaceHooks, WorkspaceHooksSubscriber, WorkspaceSummary, WorkspaceSummarySubscriber, WorkspaceUnreadSummary, WorkspacesSubscriber } from "@gadgets/workshop-shared/api";
import type { WorkspaceListing } from "./workspace-listing.js";
import { ADMIN_ACCESS_ERROR_CODES, ADMIN_GRANT_LIFETIME_SECONDS, FEEDBACK_REPORT_ERROR_CODES, MAX_PREFERENCES_SIZE, RECENT_THREADS_LIMIT, blueprintScreenshotUrl, createAdminAccessError, createFeedbackReportError, type AdminAccessGrant, type AdminUserView } from "@gadgets/workshop-shared/api";
import { WorkspaceMetadataWithTimestamps, AiChatAuthorInfo, AiModelConfig, RedactedAiModelConfig, ModelKind, modelKind, CollaboratorRole, ConnectedAccountsSubscriber, ConnectedAccountsFilter, GatekeeperVendorFilter, BlueprintMetadata, BlueprintLibrarySummary, BlueprintSource, BlueprintUserSummary, BLUEPRINT_SCREENSHOT_R2_PREFIX, GatekeeperVendorInfo, OutputSummary, ListOutputsResult, AUTH_ERROR_CODES, createAuthError, ConnectFlowStart, validateCommitEmail, NotificationSubscriber, NotificationMute, UserNotification, type DeviceSessionHandoffStart, type WebPushSubscription } from '@gadgets/workshop-shared/api';
import { AccessDescription, ActionDescription, Gatekeeper, GatekeeperUser, GatekeeperUserVerifier, GatekeeperVendor, AccountDescription, VendorDescription, GatekeeperConnectCallback, ConnectHandoff, SupportedResource, ResourceConfiguratorFrame, AppUiContext, GatekeeperUiFrame, GatekeeperUserSelection, GatekeeperUserSelectionExchange, RedeemedGatekeeperUserSelection, getResourceTypeId, findResourceType, resolveRequestedResource } from "@gadgets/workshop-shared/gatekeeper";
import { isMissingMethod } from "./share-preflight.js";
import { shouldAutoProvisionAccount, ambientGatekeeperMode } from "./provisioning-policy.js";
import { CloudflareGatekeeperUser } from "@gadgets/workshop-shared/cloudflare-gatekeeper";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import type { Singleton } from "@gadgets/typed-storage";
import {
  makeUserStorage, type BlueprintUserRecord, type CloudflareBilling, type ConnectedAccountRecord,
  type GadgetRecord, type PendingConnectFlow, type PendingDeviceHandoffRecord,
  type PendingHandoffRecord, type UserAiModelRecord, type UserStorage, type WorkspaceOutputEntry,
  type ChatReadCursor,
} from "./storage-schema/user-storage.js";
import { chatKey, chatKeyPrefix } from "./storage-schema/overseer-storage.js";
import { recordAnalytics } from "./analytics";
import { createWorkshopLogger } from "./observability";
import { getGatewayModels, type GatewayModels } from "./ai-gateway.js";
import { utcDayKey, nextUtcMidnightIso, DailyQuotaResult } from "./ai-gateway-billing/limits/config.js";
import { isCloudflareLimitsEnabled } from "./ai-gateway-billing/config.js";
import type { AdminSettings } from "./admin-settings.js";
import type { FeedbackReportsDurableObject } from "./feedback-reports.js";
import { deleteBlueprintContent } from "./blueprint-archive.js";
import { isReservedBlueprintKey, readBlueprintKvRecord } from "./storage-schema/blueprints-kv.js";
import { filterEnabledResources, isResourceDisabled, readAdminConfig } from "./admin-config.js";
import { adminAccessPolicy, feedbackReportsEnabled, namedUser } from "./admin-access.js";
import { isAdminGrantLive, isAdminGrantPrunable, newAdminGrant } from "./admin-grants.js";
import { buildGatekeeperVendorMap } from "./auth/auth-vendors.js";
import { CONNECT_FLOW_LIFETIME_MS, handoffTargetOrigin, hashPresentedSecret, hashSecret, newSecretToken, PENDING_HANDOFF_LIFETIME_MS } from "./connect-handoff.js";
import {
  authorizeDevice, deliver, deliverBadge, registerAuthorizedDevice, registerDevice,
} from "./notification-service.js";
import {
  DEVICE_HANDOFF_LIFETIME_MS, isDeviceHandoffState, sealDeviceSessionHandoff,
  type DeviceSessionCredential, type DeviceSessionHandoff,
} from "./auth/device-session-handoff.js";
import { DIRECTORY_ACTIVITY_INTERVAL_MS, type UserDirectoryActivity } from "./user-directory.js";
import { rankVisitScores, recordVisitScore } from "./frecency.js";
import type { AdminViewTerms } from "./admin-access.js";
import { openAdminUserView } from "./admin-user-view.js";
import { UserSubscriptions } from "./user-subscriptions.js";

const logger = createWorkshopLogger("workshop.user");

// How many workspaces one Outputs catch-up pass examines, bounding the Durable Objects a single
// pass wakes and how long it waits. The caller asks for the next page until catch-up is done.
const OUTPUTS_BACKFILL_PAGE = 16;

const NOTIFICATION_RETRY_LIFETIME_MS = 10 * 60_000;
// How long an account keeps the floor a rollback set for a workspace it does not list (see
// UserDurableObject.forgetWorkspaceUnread()): far longer than a first open can be on its way.
const UNLISTED_FLOOR_MS = 10 * 60_000;
const NOTIFICATION_ATTEMPT_TIMEOUT_MS = 15_000;

// Carries only failed destinations back to the local outbox; successful devices leave the retry set.
class NotificationDeliveryError extends Error {
  constructor(readonly failedSubscriptions: string[], cause: unknown) {
    super(cause instanceof Error ? cause.message : "Notification delivery failed.", {cause});
  }
}

// How many notification-service calls (device authorizations and registrations) one user may make
// per minute; see #countNotificationServiceCall().
const NOTIFICATION_SERVICE_CALLS_PER_MINUTE = 20;

// A user's notifications go to at most this many of their phones and as many browsers, the most
// recently registered of each kind, as the service keeps that many of each.
const NOTIFICATION_DEVICES_PER_KIND = 10;

/** Server-enforced lifetime of a Workshop session issued to a native device. */
export const DEVICE_SESSION_LIFETIME_MS = 30 * 24 * 60 * 60_000;

/**
 * A workspace's update about one chat, sent to `messageArrived()`. It may cover several changes
 * made since the last update. It carries the chat's current state rather than a diff, so receiving
 * it twice is harmless. "Sequence" and "visible sequence" are as described on `ChatReadCursor`.
 */
export type ChatMessageProgress = {
  /** Skip alerts at or before the user's first enrollment, without clearing queued approvals. */
  notificationBaseline?: number;
  /** Participation default for new chats. Absent on existing chats, which stay subscribed by default. */
  hasParticipated?: boolean;
  /** Whether this is enrolled fanout, rather than a one-off approval. Absent on legacy chats. */
  fanoutEnrolled?: boolean;
  /** The chat's current title and latest-message preview, for the inbox. */
  head: ChatTimelineHead;
  /**
   * When the chat's head last changed in the workspace (OverseerImpl.chatHeadUpdatedAt()): its
   * `lastActive` time, or a later change of its working or waiting state. Decides which of
   * two updates with the same latest message (e.g. from before and after a rename) is newer.
   */
  headUpdatedAt: Date;
  /**
   * Visible sequence of the chat's latest message: the total that unread counts are computed from.
   * An update older than one already received never lowers it.
   */
  latestVisibleSequence: number;
  /**
   * Profile ID of the latest visible message's author, if it's a person rather than the agent. If
   * the user wrote that message themselves while caught up, it doesn't count as unread for them.
   */
  latestMessageAuthorId?: string;
  /**
   * Sequence of the earliest new message or notification this update covers. For a user who has no
   * read state for the chat yet, everything before it counts as read and already notified. Absent
   * if only the chat's details (e.g. its title) changed.
   */
  firstMessageSequence?: number;
  /** Visible sequence of the earliest new visible message this update covers, if any. */
  firstVisibleSequence?: number;
  /**
   * Set for someone not enrolled for the chat's messages (see `fanoutEnrolled`) when only its
   * working or waiting state changed: of `head`, only that state and the title apply, on the
   * latest message the user was last sent, which their read positions are paired with. Carries
   * no positions: `latestVisibleSequence` is 0, and neither first sequence is set.
   */
  statusOnly?: true;
  /**
   * Notifications for this user that this update covers. The User DO queues them for delivery; the
   * workspace won't send them again once this call succeeds.
   */
  notifications: {
    /** Stable event ID shared by retries and delivery attempts. */
    id: string;
    /** Whether the task finished or needs permission. */
    kind: UserNotification["kind"];
    /** Chat title included in this update. */
    chatTitle: string;
    /** Timeline sequence where the event happened. */
    sequence: number;
  }[];
};

// `held`, the head a user holds of a chat, taking only the title and the working and waiting
// state from its head `current` (see ChatMessageProgress.statusOnly).
function withHeadState(held: ChatTimelineHead, current: ChatTimelineHead): ChatTimelineHead {
  let {working: _working, waiting: _waiting, ...message} = held;
  let {chatTitle, working, waiting} = current;
  return {...message, chatTitle, ...(working && {working}), ...(waiting && {waiting})};
}

/**
 * A new read position for one chat, sent by a workspace to `applyReadHorizon()` when the user marks
 * the chat read or unread there. The workspace has already checked the user's access and converted
 * the client's sequence number into a visible sequence. "Sequence" and "visible sequence" are as
 * described on `ChatReadCursor`.
 */
export type ChatReadPosition = {
  /** Participation default for new chats. Absent on existing chats, which stay subscribed by default. */
  hasParticipated?: boolean;
  /** The chat's current title and latest-message preview. */
  head: ChatTimelineHead;
  /** Workspace metadata time used to order otherwise identical heads. */
  headUpdatedAt: Date;
  /** Visible sequence of the chat's latest message. */
  latestVisibleSequence: number;
  /** Sequence of the last record to count as read, inclusive. */
  readThroughSequence: number;
  /** The same read position, as a visible sequence. */
  readThroughVisibleSequence: number;
  /**
   * Sequence through which notifications count as already handled. Used only if the user has no
   * read state for this chat yet, so that notifications from before unread tracking began are
   * never sent.
   */
  notificationBaseline: number;
};

/** Captured chat state sent on shared-workspace admission to initialize read and alert horizons. */
export type ChatAdmissionBaseline = {
  /** Participation default for new chats. Absent on existing chats, which stay subscribed by default. */
  hasParticipated?: boolean;
  /** The chat's ID within the workspace. */
  chatId: number;
  /** Earlier notifications, through this timeline sequence, are already handled. */
  notifiedThroughSequence: number;
  /** Visible position to count as read on first admission. */
  readThroughVisibleSequence?: number;
  /** Captured title and latest-message preview, if the chat still exists. */
  head?: ChatTimelineHead;
  /** Workspace metadata time used to order this captured head. */
  headUpdatedAt?: Date;
};

/**
 * How long a user selection ticket (GatekeeperUserSelection) remains
 * redeemable.
 */
export const GATEKEEPER_USER_SELECTION_LIFETIME_MS = 30 * 60 * 1000;

/**
 * Metadata about an auto-provisioned account that provides an agent singleton and/or a management UI.
 * Returned to the overseer (ambient capsules / catalog) and the management-UI listing.
 */
export type ProvidedAccountInfo = {
  accountId: number;
  vendorId: string;
  description: AccountDescription;   // carries `singleton` / `providesUi` declarations
};

// The singleton/UI methods (createAccount on GatekeeperVendor; getSingletonGatekeeperClass /
// startAppUi on GatekeeperUser) are optional on their interfaces. We don't need to probe whether a
// method is present — we already know from the declaration flags (autoProvisionsAccount /
// description.singleton / .providesUi) that we gated on — but TypeScript still can't call an optional
// method on the mapped stub type directly, so we view the stub through a plain shape that marks the
// needed method required. These are derived from the source interfaces (Pick + Required) rather than
// re-declared, so they can't drift. They are intentionally NOT wrapped in Service/Fetcher: a plain
// shape keeps the methods' declared return types (e.g. createAccount's Fetcher<GatekeeperUser>)
// usable directly, the way the runtime stub actually behaves.
type AccountCreatorStub = Required<Pick<GatekeeperVendor, "createAccount">>;
type ResourceCreatorStub = Required<Pick<GatekeeperVendor, "createResource">>;
type SingletonAccountStub = Required<Pick<GatekeeperUser, "getSingletonGatekeeperClass" | "startAppUi">>;
type CreationConfiguratorStub = Required<Pick<GatekeeperUser, "startCreationConfigurator">>;
type FileSaverStub = Required<Pick<GatekeeperUser, "saveFile">>;

function areCredentialsValid(record: ConnectedAccountRecord): boolean {
  if (record.credentialsExpired) return false;
  if (record.credentialExpiresAt && record.credentialExpiresAt.valueOf() < Date.now()) return false;
  return true;
}

/**
 * Vendor id of the Cloudflare gatekeeper (the suffix of GATEKEEPER_CLOUDFLARE, lowercased). The AI
 * Gateway billing flow is Cloudflare-specific, so several places key off this literal.
 */
export const CLOUDFLARE_VENDOR_ID = "cloudflare";

const withholdSecret = (secret: string) => secret === "" ? "" : null;

/** Withholds the non-empty secrets of `config`, for returning it to a client. */
function redactModelConfig(config: AiModelConfig): RedactedAiModelConfig {
  let {apiToken, extraHeaders, ...rest} = config;
  return {
    ...rest,
    apiToken: withholdSecret(apiToken),
    ...(extraHeaders && {extraHeaders: Object.fromEntries(
        Object.entries(extraHeaders).map(([name, value]) => [name, withholdSecret(value)]))}),
  };
}

/**
 * Fills in the `null` secrets of `config` from `source`, throwing if `source` is absent or doesn't
 * hold them. Secrets only carry over to the endpoint they were configured for: otherwise a client
 * could point the model at its own server and receive them.
 */
function resolveWithheldSecrets(
    config: RedactedAiModelConfig, source?: AiModelConfig): AiModelConfig {
  let resolve = (secret: string | null, stored: string | undefined, what: string) => {
    if (secret !== null) return secret;
    if (!source) {
      throw new Error(`A value for ${what} is required.`);
    }
    if (source.provider !== config.provider || (source.apiUrl ?? "") !== (config.apiUrl ?? "")) {
      throw new Error(`Please re-enter ${what}, since the provider or API URL changed.`);
    }
    if (stored === undefined) {
      throw new Error(`There is no stored ${what} to keep.`);
    }
    return stored;
  };

  let storedHeader = (name: string) => source?.extraHeaders && Object.hasOwn(source.extraHeaders, name)
      ? source.extraHeaders[name] : undefined;

  let {apiToken, extraHeaders, ...rest} = config;
  return {
    ...rest,
    apiToken: resolve(apiToken, source?.apiToken, "the API token"),
    ...(extraHeaders && {extraHeaders: Object.fromEntries(
        Object.entries(extraHeaders).map(([name, value]) =>
            [name, resolve(value, storedHeader(name), `the value of header "${name}"`)]))}),
  };
}

export type UserChatContext = {
  profile: AiChatAuthorInfo;
  aiModel?: UserAiModelRecord;
  quickModel?: AiModelConfig;
}

function isFullyCreated(g: GadgetRecord): g is GadgetRecord & {lastActive: Date} {
  return g.lastActive !== undefined;
}

function workspaceListing(record: GadgetRecord): WorkspaceMetadataWithTimestamps | null {
  if (!isFullyCreated(record)) return null;
  if (!("chatSeedPending" in record)) return record;
  let {chatSeedPending: _seed, ...listing} = record;
  return listing;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length != b.length) {
    return false;
  }

  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a[i] ^ b[i];
  }

  return result === 0;
}

function unavailableGatekeeperVendorInfo(id: string): GatekeeperVendorInfo {
  return {
    id,
    unavailable: true,
    description: {
      displayName: id,
      url: "",
      tagline: "Temporarily unavailable",
      description: "This gatekeeper could not be loaded.",
    },
    supportedResources: [],
  };
}

async function checkGatekeeperVendorFilter(
    vendor: Service<GatekeeperVendor> | Service<GatekeeperUser>,
    vendorId: string,
    filter: GatekeeperVendorFilter): Promise<boolean> {
  try {
    if (filter.vendorIds !== undefined && !filter.vendorIds.includes(vendorId)) {
      return false;
    }

    if (filter.resourceUrl) {
      let resources = await vendor.getSupportedResources();
      let matched = false;
      for (let resource of resources) {
        if (typeof resource.urlPattern !== "string") {
          // Guard against gatekeepers returning a non-string urlPattern for now.
          //
          // TODO: Consider whether this is the API we want for getSupportedResources(). Is URLPattern
          //   even the right thing?
          throw new Error("Gatekeeper returned non-string urlPattern from getSupportedResources()");
        }

        if (new URLPattern(resource.urlPattern).test(filter.resourceUrl)) {
          matched = true;
          break;
        }
      }
      if (!matched) return false;
    }

    return true;
  } catch (err) {
    // This function is called when iterating over several gatekeepers to filter them. If one of
    // them throws we don't want to block the whole list, so instead log the error and assume this
    // gatekeeper should be filtered.
    logger.warn("gatekeeper filter check failed", {
      event: "gatekeeper.filter.check.failed", vendorId, error: err,
    });
    return false;
  }
}

/** Durable Object that stores information about a user. */
export class UserDurableObject extends DurableObject<Cloudflare.Env> {
  private storage: UserStorage;
  private vendors: Map<string, Service<GatekeeperVendor>>;
  private adminSettings: DurableObjectNamespace<AdminSettings>;
  // The deployment's feedback reports, which show the grant their reporter gives with one.
  private feedbackReports: DurableObjectNamespace<FeedbackReportsDurableObject>;
  #notificationSubscribers = new UserSubscriptions<NotificationSubscriber>(this.ctx);
  // The current minute of notification-service calls: when it began, and the calls made in it.
  #notificationCallWindowStart = -Infinity;
  #notificationCallsInWindow = 0;
  // The latest registration with the notification service; the next one waits for it to settle.
  #notificationRegistration: Promise<unknown> = Promise.resolve();
  #unreadSubscribers = new UserSubscriptions<UnreadStateSubscriber, UnreadStateScope>(this.ctx);
  #summarySubscribers = new UserSubscriptions<WorkspaceSummarySubscriber>(this.ctx);
  #hookSubscribers = new UserSubscriptions<WorkspaceHooksSubscriber>(this.ctx);
  #outputSubscribers = new UserSubscriptions<OutputsSubscriber>(this.ctx);
  // A live push (even an empty one) supersedes an index read that is still in flight.
  #pendingOutputBackfills = new Set<string>();
  // The subscriptions' catch-up, run once however many subscribe while it runs.
  #outputsBackfill?: Promise<void>;
  // The page of the outputs catch-up being read, shared by every caller that asks meanwhile.
  #outputsBackfillPage?: Promise<boolean>;
  #ownBlueprintSubscribers = new UserSubscriptions<OwnBlueprintsSubscriber>(this.ctx);
  #preferenceSubscribers = new UserSubscriptions<UserPreferencesSubscriber>(this.ctx);
  #workspacesSubscribers = new UserSubscriptions<WorkspacesSubscriber>(this.ctx);
  #appDiscovery = new Map<number, Promise<void>>();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);

    this.storage = makeUserStorage(ctx.storage);
    for (let cursor of this.storage.chatReadCursors.list()) {
      this.#readCursors.set(`${cursor.workspaceId}:${cursor.chatId}`, cursor);
    }
    this.storage.chatReadCursors.subscribe({
      add: cursor => { this.#readCursors.set(`${cursor.workspaceId}:${cursor.chatId}`, cursor); },
      update: (_old, cursor) => { this.#readCursors.set(`${cursor.workspaceId}:${cursor.chatId}`, cursor); },
      remove: cursor => { this.#readCursors.delete(`${cursor.workspaceId}:${cursor.chatId}`); },
    });
    // Only headers/counts are cached. The queue's durable rows remain the source of work.
    const queued = (workspaceId: string, chatId: number, delta: number) => {
      let key = `${workspaceId}:${chatId}`;
      let count = (this.#notificationChats.get(key)?.count ?? 0) + delta;
      if (count) this.#notificationChats.set(key, {workspaceId, chatId, count});
      else this.#notificationChats.delete(key);
    };
    for (let event of this.storage.notificationOutbox.list()) queued(event.workspaceId, event.chatId, 1);
    this.storage.notificationOutbox.subscribe({
      add: event => queued(event.workspaceId, event.chatId, 1),
      update: () => {},
      remove: event => queued(event.workspaceId, event.chatId, -1),
    });
    for (let listing of this.storage.gadgets.list()) {
      if (listing.role !== "use") this.#unreadWorkspaces.set(listing.id, new AbortController());
    }
    this.storage.gadgets.subscribe({
      add: listing => {
        if (listing.role !== "use") this.#unreadWorkspaces.set(listing.id, new AbortController());
        this.#workspaceListingChanged(undefined, listing);
        if (isFullyCreated(listing)) this.#workspaceOutputsChanged(listing.id);
      },
      update: (old, listing) => {
        this.#workspaceListingChanged(old, listing);
        if (listing.role === "use") {
          this.#unreadWorkspaces.get(listing.id)?.abort();
          this.#unreadWorkspaces.delete(listing.id);
          this.#dropWorkspaceSummary(listing.id);
        }
        if (this.#outputSubscribers.size) {
          let created = isFullyCreated(listing);
          if (created !== isFullyCreated(old) || (created && (old.title !== listing.title ||
              old.role !== listing.role || old.lastActive?.getTime() !== listing.lastActive?.getTime() ||
              JSON.stringify(old.owner) !== JSON.stringify(listing.owner)))) {
            this.#workspaceOutputsChanged(listing.id);
          }
        }
        if (listing.role !== "use" && !this.#unreadWorkspaces.has(listing.id)) this.#unreadWorkspaces.set(listing.id, new AbortController());
      },
      remove: listing => {
        this.#workspaceListingChanged(listing, undefined);
        this.#unreadWorkspaces.get(listing.id)?.abort();
        this.#unreadWorkspaces.delete(listing.id);
        this.#dropWorkspaceSummary(listing.id);
        this.storage.listingRevs.delete(listing.id);
        // A rollback's floor outlives the listing for a time, as one set for a workspace not
        // listed does (see forgetWorkspaceUnread()): an open sent before the rollback may
        // still be on its way, and would list the workspace again.
        this.#dropLapsedChatFloors();
        let floor = this.storage.chatFloors.get(listing.id);
        if (floor) this.storage.chatFloors.put({...floor, until: Date.now() + UNLISTED_FLOOR_MS});
        this.#workspaceOutputsChanged(listing.id);
      },
    });
    this.#initializeBlueprintTracking();
    this.adminSettings = this.ctx.exports.AdminSettings;
    this.feedbackReports = this.ctx.exports.FeedbackReportsDurableObject;

    this.vendors = buildGatekeeperVendorMap(env);
    if (this.#notificationChats.size) {
      this.ctx.waitUntil((async () => {
        if (await this.ctx.storage.getAlarm() === null) await this.#armExpirySweep();
        await this.#deliverNotifications();
      })().catch(error => {
        logger.warn("unread recovery deferred", {event: "chat.unread.recovery.deferred", error});
      }));
    }
  }

  // Mirrors the profile into the deployment-wide user directory, with when the
  // account was created and, when `session` says a session is starting, its
  // start, at most once per DIRECTORY_ACTIVITY_INTERVAL_MS. Best-effort and
  // does not block the caller. The `syncUser` call opens this DO's input gate,
  // so a rename can start a second sync while one is in flight, and the two can
  // reach the directory in either order. Each sync carries its `profileRev` and
  // the directory keeps the highest, and it keeps the latest login time it is
  // sent: the profile converges by revision and the login time by maximum, so
  // neither needs ordering here. `directoryRev` and `directoryLoginAt` only
  // advance, and a failed sync leaves both behind so the next session retries.
  #syncDirectory(session: boolean): void {
    const rev = this.storage.profileRev.get();
    const now = Date.now();
    const reportLogin =
        session && now - this.storage.directoryLoginAt.get() >= DIRECTORY_ACTIVITY_INTERVAL_MS;
    if (rev === this.storage.directoryRev.get() && !reportLogin) return;
    const profile = this.storage.profile.get();
    const createdAt = this.storage.createdAt.get();
    const activity: UserDirectoryActivity = {
      ...createdAt && { created: createdAt },
      ...reportLogin && { lastLogin: new Date(now) },
    };
    this.ctx.exports.UserDirectoryDurableObject.getByName("")
        .syncUser({ id: profile.id, name: profile.name }, rev, activity)
        .then(() => {
          if (rev > this.storage.directoryRev.get()) this.storage.directoryRev.put(rev);
          if (reportLogin && now > this.storage.directoryLoginAt.get()) {
            this.storage.directoryLoginAt.put(now);
          }
        }, (error: unknown) => {
          logger.warn("failed to sync user directory record", {
            event: "user.directory.sync.failed",
            error,
          });
        });
  }

  async authenticate(token: string): Promise<void> {
    let tokenBytes: Uint8Array;
    try {
      tokenBytes = Uint8Array.fromBase64(token);
    } catch {
      // A corrupt (non-Base64) token must classify as an auth failure like any other bad token,
      // not surface as the decoder's SyntaxError.
      throw createAuthError(AUTH_ERROR_CODES.invalidSessionToken);
    }
    let hash = await crypto.subtle.digest('SHA-256', tokenBytes);
    let tokenId = new Uint8Array(hash).toHex();
    let session = this.storage.sessions.get(tokenId);
    if (!session) {
      throw createAuthError(AUTH_ERROR_CODES.invalidSessionToken);
    }
    const now = Date.now();
    if ((session.expiresAt && session.expiresAt.getTime() <= now) ||
        (session.pendingUntil && session.pendingUntil.getTime() <= now)) {
      this.storage.sessions.delete(tokenId);
      throw createAuthError(AUTH_ERROR_CODES.invalidSessionToken);
    }
    if (session.pendingUntil) {
      throw createAuthError(AUTH_ERROR_CODES.invalidSessionToken);
    }
    this.#syncDirectory(true);
  }

  /**
   * Returns true when this login created the account on first use. When the account doesn't yet
   * exist and `allowCreate` is false (deployment signups are closed), refuses rather than creating —
   * existing users can still sign in.
   */
  async authenticateFromCfAccess(email: string, allowCreate: boolean): Promise<boolean> {
    const isNew = !this.storage.created.get();
    if (isNew) {
      if (!allowCreate) {
        throw new Error("New sign-ups are currently disabled on this deployment.");
      }
      // Create on first use.
      this.storage.created.put(true);
      this.storage.createdAt.put(new Date());
      this.storage.profile.put({
        type: "user",
        name: email.split("@")[0],
        id: email,
      });
    }
    this.#syncDirectory(true);
    return isNew;
  }

  async #newSessionToken(options: { expiresAt?: Date; pendingUntil?: Date } = {}): Promise<string> {
    let { secret, hash: tokenId } = await newSecretToken();
    this.storage.sessions.put({ tokenId, created: new Date(), ...options });
    return secret.toBase64();
  }

  /**
   * Stage an idempotent, single-use transfer without returning encrypted credentials to page
   * JavaScript. A Workshop session remains inactive until the HTTPS callback consumes the record;
   * an Access token is already bounded by its JWT expiry and is stored only inside `handoff`.
   */
  async stageDeviceSessionHandoff(publicKey: string, state: string, accessJwt?: string)
      : Promise<DeviceSessionHandoffStart> {
    if (!this.storage.created.get()) {
      throw createAuthError(AUTH_ERROR_CODES.invalidSessionToken);
    }
    if (!isDeviceHandoffState(state)) throw new Error("Invalid device sign-in state.");
    const stateHash = await hashSecret(new TextEncoder().encode(state));
    const existing = this.storage.pendingDeviceHandoffs.get(stateHash);
    if (existing && existing.expiresAt.getTime() > Date.now()) {
      if (existing.publicKey !== publicKey) {
        throw new Error("This device sign-in state is already bound to another key.");
      }
      // Reissue only the one-use ticket; a retry must not mint another credential or session.
      const { secret, hash: ticketHash } = await newSecretToken();
      this.storage.pendingDeviceHandoffs.put({ ...existing, ticketHash });
      return { userDoId: this.ctx.id.toString(), ticket: secret.toHex() };
    }
    if (existing) this.#dropPendingDeviceHandoff(existing);

    const { secret: ticket, hash: ticketHash } = await newSecretToken();
    const now = Date.now();
    const handoffExpiresAt = now + DEVICE_HANDOFF_LIFETIME_MS;
    let credential: DeviceSessionCredential;
    let sessionTokenId: string | undefined;
    let deviceSessionExpiresAt: number | undefined;
    if (accessJwt) {
      credential = { kind: "cloudflare-access", token: accessJwt };
    } else {
      const { secret, hash } = await newSecretToken();
      sessionTokenId = hash;
      deviceSessionExpiresAt = now + DEVICE_SESSION_LIFETIME_MS;
      credential = {
        kind: "workshop",
        token: `${this.storage.profile.get().id}:${secret.toBase64()}`,
        expiresAt: deviceSessionExpiresAt,
      };
    }
    const handoff = await sealDeviceSessionHandoff(
        publicKey, state, credential, handoffExpiresAt);
    if (sessionTokenId && deviceSessionExpiresAt) {
      this.storage.sessions.put({
        tokenId: sessionTokenId,
        created: new Date(now),
        expiresAt: new Date(deviceSessionExpiresAt),
        pendingUntil: new Date(handoffExpiresAt),
      });
    }
    this.storage.pendingDeviceHandoffs.put({
      stateHash,
      ticketHash,
      publicKey,
      handoff,
      expiresAt: new Date(handoffExpiresAt),
      sessionTokenId,
    });
    await this.#armExpirySweep();
    logger.info("device session handoff staged", {
      event: "auth.device_handoff.staged",
      credentialKind: credential.kind,
    });
    return { userDoId: this.ctx.id.toString(), ticket: ticket.toHex() };
  }

  /** Consume a staged handoff once and activate its pending Workshop device session, if any. */
  async consumeDeviceSessionHandoff(state: string, ticket: string): Promise<DeviceSessionHandoff | null> {
    if (!isDeviceHandoffState(state)) return null;
    const presentedHash = hashPresentedSecret(ticket);
    if (!presentedHash) return null;
    const stateHash = await hashSecret(new TextEncoder().encode(state));
    const pending = this.storage.pendingDeviceHandoffs.get(stateHash);
    if (!pending) return null;
    if (pending.expiresAt.getTime() <= Date.now()) {
      this.#dropPendingDeviceHandoff(pending);
      await this.#armExpirySweep();
      return null;
    }
    if (pending.ticketHash !== await presentedHash) return null;
    this.storage.pendingDeviceHandoffs.delete(stateHash);
    if (pending.sessionTokenId) {
      const session = this.storage.sessions.get(pending.sessionTokenId);
      if (!session || !session.pendingUntil || session.pendingUntil.getTime() <= Date.now()) {
        if (session) this.storage.sessions.delete(pending.sessionTokenId);
        await this.#armExpirySweep();
        return null;
      }
      const { pendingUntil: _pendingUntil, ...active } = session;
      this.storage.sessions.put(active);
    }
    await this.#armExpirySweep();
    logger.info("device session handoff consumed", {
      event: "auth.device_handoff.consumed",
      credentialKind: pending.sessionTokenId ? "workshop" : "cloudflare-access",
    });
    return pending.handoff;
  }

  async login(passwordHash: Uint8Array): Promise<string | null> {
    let passwordHashHash = new Uint8Array(await crypto.subtle.digest('SHA-256', passwordHash));

    let actualHashHash = this.storage.passwordHashHash.get();
    if (!actualHashHash) {
      return null;
    }

    if (!bytesEqual(passwordHashHash, actualHashHash)) {
      return null;
    }

    return this.#newSessionToken();
  }

  async createAccount(username: string, displayName: string, passwordHash: Uint8Array)
      : Promise<string | null> {
    if (this.storage.created.get()) {
      return null;
    }

    this.storage.created.put(true);
    this.storage.createdAt.put(new Date());
    this.storage.profile.put({
      type: "user",
      name: displayName,
      id: username,
    });

    let passwordHashHash = new Uint8Array(await crypto.subtle.digest('SHA-256', passwordHash));
    this.storage.passwordHashHash.put(passwordHashHash);

    return this.#newSessionToken();
  }

  /**
   * Log in via an authentication gatekeeper, creating the account on first use. The user DO is keyed
   * by the verified email (this DO's id derives from idFromName(email)), so `email` is also used as
   * the profile id and the initial display name is the email's local-part — consistent with the
   * Cloudflare Access flow. Password login is left disabled for these accounts. Returns the session
   * secret to store client-side.
   *
   * The profile is written only on first sign-in. We intentionally do NOT refresh the display name
   * on later logins: once set, the name is the user's to change (via setOwnDisplayName), so we don't
   * clobber a customized name with the email local-part.
   *
   * When the account doesn't yet exist and `allowCreate` is false (deployment signups are closed),
   * returns null instead of creating one — existing users can still sign in.
   */
  async loginOrCreateViaGatekeeper(email: string, allowCreate: boolean): Promise<string | null> {
    if (!this.storage.created.get()) {
      if (!allowCreate) return null;
      this.storage.created.put(true);
      this.storage.createdAt.put(new Date());
      this.storage.profile.put({
        type: "user",
        name: email.split("@")[0],
        id: email,
      });
      recordAnalytics(this.ctx, this.env, {
        event_name: "account_created",
        user_id: this.ctx.id.toString(),
        source: "gatekeeper",
      });
    }
    recordAnalytics(this.ctx, this.env, {
      event_name: "user_authenticated",
      user_id: this.ctx.id.toString(),
      source: "gatekeeper",
    });
    return this.#newSessionToken();
  }

  /** Whether this account has a password set (false for gatekeeper sign-in accounts). */
  async hasPasswordLogin(): Promise<boolean> {
    return this.storage.passwordHashHash.get() !== null;
  }

  /** Vouch for this authenticated user using the installation's registered signing identity. */
  async authorizeNotificationDevice(): Promise<string> {
    this.#countNotificationServiceCall();
    return authorizeDevice(this.env, this.#notificationSubject);
  }

  /**
   * Exchange a native app's one-time device registration, or a browser's Web Push subscription,
   * for that device's push subscription.
   */
  async registerNotificationDevice(registration: string | WebPushSubscription): Promise<void> {
    this.#countNotificationServiceCall();
    let store = typeof registration === "string"
        ? this.storage.phoneNotificationSubscriptions
        : this.storage.browserNotificationSubscriptions;
    await this.#registerNotificationSubscription(
        store, () => registerDevice(this.env, registration, this.#notificationSubject));
  }

  /** Exchange a CFOS-authorized native registration under this User DO's central subject. */
  async registerAuthorizedNotificationDevice(deviceRegistrationId: string): Promise<void> {
    this.#countNotificationServiceCall();
    await this.#registerNotificationSubscription(this.storage.phoneNotificationSubscriptions,
        () => registerAuthorizedDevice(this.env, deviceRegistrationId, this.#notificationSubject));
  }

  // Counts one signed request to the notification service, throwing past
  // NOTIFICATION_SERVICE_CALLS_PER_MINUTE in a minute-long window so the caller signs and sends
  // nothing. Each request touches this installation's records at the central service, which all its
  // users share, so one user's loop would make them hot for the whole installation. The check and
  // the increment run before any await, so concurrent calls can't race past the limit. The count is
  // kept in memory, so a reset forgets at most one window.
  #countNotificationServiceCall(): void {
    let now = Date.now();
    if (now - this.#notificationCallWindowStart >= 60_000) {
      this.#notificationCallWindowStart = now;
      this.#notificationCallsInWindow = 0;
    }
    if (++this.#notificationCallsInWindow > NOTIFICATION_SERVICE_CALLS_PER_MINUTE) {
      throw new Error("Too many notification requests. Try again in a minute.");
    }
  }

  get #notificationSubject(): string {
    return this.ctx.id.toString();
  }

  // Registers one device at a time, so `store` lists them in the order the service received them,
  // and keeps the latest NOTIFICATION_DEVICES_PER_KIND. That bounds each notification's fan-out: a
  // device the service evicted would otherwise stay until a push to it was refused as dead, so a
  // registration loop could pile up devices to push to. It mirrors the service's caps but isn't
  // authoritative, so a live device can still be dropped (see docs/notifications.md).
  #registerNotificationSubscription(
      store: Singleton<Record<string, string>>,
      register: () => ReturnType<typeof registerDevice>): Promise<void> {
    let registered = this.#notificationRegistration.then(async () => {
      let { deviceKey, subscriptionId } = await register();
      let others = Object.entries(store.get()).filter(([key]) => key !== deviceKey);
      store.put(Object.fromEntries(
          [...others, [deviceKey, subscriptionId]].slice(-NOTIFICATION_DEVICES_PER_KIND)));
      if (store === this.storage.phoneNotificationSubscriptions) this.#queueBadge(true);
    });
    this.#notificationRegistration = registered.catch(() => {});
    return registered;
  }

  /** Subscribe an authenticated client, including background listeners, to live notifications. */
  async subscribeToNotifications(
      subscriber: RpcStub<NotificationSubscriber>): Promise<RpcStub<{}>> {
    return this.#notificationSubscribers.add(subscriber, null);
  }

  /** See `AuthenticatedApi.setWorkspaceNotificationMute()`. */
  async setWorkspaceNotificationMute(workspaceId: string, mute: NotificationMute | null)
      : Promise<void> {
    let record = this.storage.gadgets.get(workspaceId);
    if (!record) throw new Error("No such workspace belonging to user.");
    record.notificationMute = mute ?? undefined;
    this.storage.gadgets.put(record);
  }

  #readCursors = new Map<string, ChatReadCursor>();
  // Each listing lifetime has an identity so pre-removal work cannot commit after readmission.
  #unreadWorkspaces = new Map<string, AbortController>();
  #chatWork = new Map<string, Promise<void>>();
  #notificationChats = new Map<string, {workspaceId: string; chatId: number; count: number}>();

  #cursor(workspaceId: string, chatId: number): ChatReadCursor {
    return this.#readCursors.get(`${workspaceId}:${chatId}`) ??
      {workspaceId, chatId, readThroughSequence: -1, unreadCount: 0, notifiedThroughSequence: -1};
  }

  #storeCursor(cursor: ChatReadCursor): boolean {
    let old = this.#readCursors.get(`${cursor.workspaceId}:${cursor.chatId}`);
    if (old && old.readThroughSequence === cursor.readThroughSequence &&
        old.readThroughVisibleSequence === cursor.readThroughVisibleSequence &&
        old.latestVisibleSequence === cursor.latestVisibleSequence &&
        old.unreadCount === cursor.unreadCount &&
        old.notifiedThroughSequence === cursor.notifiedThroughSequence &&
        old.notificationsEnabled === cursor.notificationsEnabled &&
        old.hasParticipated === cursor.hasParticipated &&
        old.fanoutEnrolled === cursor.fanoutEnrolled &&
        old.notifiedEventIds?.join() === cursor.notifiedEventIds?.join() && old.deleted === cursor.deleted &&
        old.head?.chatTitle === cursor.head?.chatTitle && old.head?.latestSequence === cursor.head?.latestSequence &&
        old.head?.latestMessagePreview === cursor.head?.latestMessagePreview &&
        old.headUpdatedAt?.getTime() === cursor.headUpdatedAt?.getTime() &&
        old.head?.latestActivityAt?.getTime() === cursor.head?.latestActivityAt?.getTime() &&
        old.head?.working === cursor.head?.working &&
        JSON.stringify(old.head?.waiting) === JSON.stringify(cursor.head?.waiting)) return false;
    this.storage.chatReadCursors.put(cursor);
    return true;
  }

  #mergeHead(current: ChatReadCursor, incoming: {head?: ChatTimelineHead; headUpdatedAt?: Date; hasParticipated?: boolean}) {
    let at = incoming.headUpdatedAt?.getTime(), previous = current.headUpdatedAt?.getTime();
    let newer = incoming.head && (!current.head || incoming.head.latestSequence > current.head.latestSequence ||
      (incoming.head.latestSequence === current.head.latestSequence &&
        at !== undefined && (previous === undefined || at > previous)));
    return {...(newer ? {head: incoming.head, headUpdatedAt: incoming.headUpdatedAt} :
      {head: current.head, headUpdatedAt: current.headUpdatedAt}),
      hasParticipated: current.hasParticipated === true ? true : incoming.hasParticipated ?? current.hasParticipated};
  }

  #hasWorkspace(workspaceId: string): boolean {
    return this.#unreadWorkspaces.has(workspaceId);
  }

  // Whether chat state a workspace stamped `generation` (see OverseerImpl.chatGeneration) was
  // sent before the rollback this account last dropped the workspace's chats for
  // (forgetWorkspaceUnread()). It is of what that rollback discarded: taken, it would put back a
  // read position, or a deleted chat's marker, for a chat the rollback brought back. Calls on
  // separate stubs arrive in no set order, so one sent first can arrive last. Chat state that
  // carries no stamp is from a workspace built before it carried one, which rolled nothing back.
  #discarded(workspaceId: string, generation: number | undefined): boolean {
    let floor = this.storage.chatFloors.get(workspaceId);
    return floor !== undefined && generation !== undefined && generation < floor.generation &&
        this.#floorHolds(floor);
  }

  // Whether a floor still holds: for as long as its workspace is listed, and for a workspace
  // not listed (an open may be on its way) until the time it was given.
  #floorHolds(floor: {workspaceId: string; until?: number}): boolean {
    return floor.until === undefined || Date.now() <= floor.until ||
        this.storage.gadgets.get(floor.workspaceId) !== undefined;
  }

  // Drops the floors that no longer hold, so that an account keeps none for good of a workspace
  // it does not list. Called whenever one is given a time to hold until.
  #dropLapsedChatFloors(): void {
    for (let floor of Array.from(this.storage.chatFloors.list())) {
      if (!this.#floorHolds(floor)) this.storage.chatFloors.deleteRecord(floor);
    }
  }

  #wasNotified(cursor: ChatReadCursor, event: {sequence: number; id: string}): boolean {
    return event.sequence < cursor.notifiedThroughSequence ||
      (event.sequence === cursor.notifiedThroughSequence &&
        (!cursor.notifiedEventIds || cursor.notifiedEventIds.includes(event.id)));
  }

  #acknowledgeNotification(cursor: ChatReadCursor, event: {sequence: number; id: string}): ChatReadCursor {
    return this.#wasNotified(cursor, event) ? cursor : {...cursor, notifiedThroughSequence: event.sequence,
      notifiedEventIds: [...(event.sequence === cursor.notifiedThroughSequence
        ? cursor.notifiedEventIds ?? [] : []), event.id]};
  }

  // Only alert delivery awaits under the mutex. Counts and read commands commit synchronously
  // so a slow notification provider cannot delay read horizons or badge updates.
  async #serialize(key: string, operation: () => Promise<void>) {
    let previous = this.#chatWork.get(key) ?? Promise.resolve();
    let current = previous.catch(() => {}).then(operation);
    this.#chatWork.set(key, current);
    try { await current; }
    finally { if (this.#chatWork.get(key) === current) this.#chatWork.delete(key); }
  }

  #unreadSnapshot(scope: UnreadStateScope, summary = this.#unreadSummary()): UserUnreadState {
    // The tracked chats with a head, newest latest message first.
    if (scope === "recent") {
      return {...summary, chats: [...this.#readCursors.values()]
        .filter(cursor => cursor.head && this.#hasWorkspace(cursor.workspaceId) && !cursor.deleted)
        .toSorted((a, b) => (b.head?.latestActivityAt?.getTime() ?? 0) - (a.head?.latestActivityAt?.getTime() ?? 0))
        .slice(0, RECENT_THREADS_LIMIT)
        .map(cursor => this.#unreadThread(cursor))};
    }
    let chats: ChatReadState[] = [];
    if (scope !== "summary") {
      for (let cursor of this.#readCursors.values()) {
        if (this.#hasWorkspace(cursor.workspaceId) && !cursor.deleted &&
            (scope === "unread" ? cursor.unreadCount > 0 && this.#chatNotificationsEnabled(cursor) : cursor.workspaceId === scope.workspaceId)) {
          chats.push(this.#readState(cursor));
        }
      }
    }
    return {...summary, chats};
  }

  #readState(cursor: ChatReadCursor): ChatReadState {
    return {workspaceId: cursor.workspaceId, chatId: cursor.chatId,
      readThroughSequence: cursor.readThroughSequence, unreadMessageCount: cursor.unreadCount,
      ...(cursor.readThroughVisibleSequence === undefined || cursor.fanoutEnrolled === false
        ? {readStatePending: true as const} : {}),
      notificationsEnabled: this.#chatNotificationsEnabled(cursor),
      notificationsEnabledOverride: cursor.notificationsEnabled,
      ...(cursor.hasParticipated === true ? {participated: true as const} : {})};
  }

  #unreadThread(cursor: ChatReadCursor): UnreadThread {
    return {...this.#readState(cursor),
      chatTitle: cursor.head?.chatTitle ?? `Thread ${cursor.chatId}`,
      latestSequence: cursor.head?.latestSequence ?? -1,
      latestMessagePreview: cursor.head?.latestMessagePreview,
      latestActivityAt: cursor.head?.latestActivityAt,
      latestAuthor: cursor.head?.latestAuthor,
      ...(cursor.head?.working ? {working: true as const} : {}),
      ...(cursor.head?.waiting ? {waiting: cursor.head.waiting} : {})};
  }

  #chatNotificationsEnabled(cursor: ChatReadCursor): boolean {
    return cursor.notificationsEnabled ?? cursor.hasParticipated !== false;
  }

  #chatAlertEnabled(cursor: ChatReadCursor, kind: UserNotification["kind"]): boolean {
    // Approval requests bypass the participation default, but never an explicit mute.
    return this.#chatNotificationsEnabled(cursor) ||
      (kind === "permissionRequested" && cursor.notificationsEnabled !== false);
  }

  // Consume alerts independently of read history, so unmuting cannot replay them.
  #skipChatNotifications(cursor: ChatReadCursor, through = cursor.head?.latestSequence ?? -1): ChatReadCursor {
    let events = this.#notificationChats.has(`${cursor.workspaceId}:${cursor.chatId}`)
      ? Array.from(this.storage.notificationOutbox.list({prefix: `${cursor.workspaceId}:${chatKeyPrefix(cursor.chatId)}`})) : [];
    for (let event of events) {
      through = Math.max(through, event.sequence);
      this.storage.notificationOutbox.deleteRecord(event);
    }
    return {...cursor,
      notifiedThroughSequence: Math.max(cursor.notifiedThroughSequence, through), notifiedEventIds: undefined};
  }

  /**
   * Store this user's per-chat override using an authorized workspace snapshot, without a
   * callback. `generation` is the workspace's stamp on what it sends: a write from before a
   * rollback this account dropped the workspace's chats for changes nothing (see #discarded()).
   */
  async setChatNotificationsEnabled(workspaceId: string, chatId: number, enabled: boolean,
      baseline: Pick<ChatAdmissionBaseline, "hasParticipated" | "notifiedThroughSequence">,
      generation?: number): Promise<void> {
    if (!this.#hasWorkspace(workspaceId)) throw new Error("Workspace is not available.");
    if (this.#discarded(workspaceId, generation)) return;
    let current = this.#cursor(workspaceId, chatId);
    if (current.deleted) throw new Error("Chat has been deleted.");
    if (current.notificationsEnabled === enabled) return;
    this.ctx.storage.transactionSync(() => {
      // Preference changes leave read accounting and its paired head to ordinary fanout.
      let cursor = {...current, notificationsEnabled: enabled,
        hasParticipated: current.hasParticipated === true ? true : baseline.hasParticipated ?? current.hasParticipated};
      this.#storeCursor(this.#skipChatNotifications(cursor, baseline.notifiedThroughSequence));
    });
    this.#unreadChanged(workspaceId, chatId);
    await this.#armExpirySweep();
  }

  /**
   * Called by a workspace when the user marks one of its chats read (`rewind` false) or unread
   * (`rewind` true); see `Overseer.markChatRead()` / `markChatUnread()`. Returns whether the user's
   * read state changed. Uses only this DO's own state, and never delivers queued notifications, so
   * a delivery failure can't make the read command fail.
   */
  async applyReadHorizon(workspaceId: string, chatId: number, position: ChatReadPosition,
      rewind: boolean, generation?: number): Promise<boolean> {
    if (!this.#hasWorkspace(workspaceId) || this.#discarded(workspaceId, generation)) return false;
    let key = `${workspaceId}:${chatId}`;
    let current = this.#cursor(workspaceId, chatId);
    if (current.deleted) return false;
    let through = position.readThroughSequence;
    let visible = position.readThroughVisibleSequence;
    // An own-message arrival may already have advanced beyond this source-authorized boundary.
    if (!rewind && current.readThroughSequence > through) {
      through = current.readThroughSequence;
      visible = current.readThroughVisibleSequence!;
    }
    let latest = Math.max(current.latestVisibleSequence ?? 0, position.latestVisibleSequence);
    let changed = this.#storeCursor({...current, ...this.#mergeHead(current, position),
      readThroughSequence: through, readThroughVisibleSequence: visible,
      fanoutEnrolled: true,
      latestVisibleSequence: latest, unreadCount: latest - visible,
      notifiedThroughSequence: this.#readCursors.has(key) ? current.notifiedThroughSequence : position.notificationBaseline});
    if (changed) this.#unreadChanged(workspaceId, chatId);
    return changed;
  }

  // Only notification delivery takes this path. All payloads needed for recovery are local.
  async #processChat(workspaceId: string, chatId: number, retryFailures = false): Promise<void> {
    let admission = this.#unreadWorkspaces.get(workspaceId);
    let key = `${workspaceId}:${chatId}`;
    let hadNotifications = this.#notificationChats.has(key);
    try {
      await this.#serialize(key, async () => {
        if (!admission || this.#unreadWorkspaces.get(workspaceId) !== admission) return;
        let failures: unknown[] = [];
        let events = [...this.storage.notificationOutbox.list({prefix: `${workspaceId}:${chatKeyPrefix(chatId)}`})];
        for (let event of events) {
          if (this.#unreadWorkspaces.get(workspaceId) !== admission) return;
          let cursor = this.#readCursors.get(key);
          if (!cursor || cursor.deleted) return;
          if (cursor.notificationsEnabled === false) {
            this.ctx.storage.transactionSync(() => this.#storeCursor(this.#skipChatNotifications(cursor)));
            return;
          }
          let expired = event.expiresAt.getTime() <= Date.now();
          let skipped = !this.#chatAlertEnabled(cursor, event.kind);
          // Arrivals deliver new work; only alarm/restart recovery retries failed destinations.
          if (!expired && !skipped && event.failedSubscriptions !== undefined && !retryFailures) continue;
          if (!expired && !skipped) {
            let {sequence: _, expiresAt, failedSubscriptions, ...notification} = event;
            try {
              await this.publishNotification(notification, expiresAt.getTime(), failedSubscriptions, event.sequence);
            } catch (error) {
              if (this.#unreadWorkspaces.get(workspaceId) !== admission) return;
              let current = this.#readCursors.get(key);
              if (!current || current.deleted || !this.#chatAlertEnabled(current, event.kind) ||
                  !this.storage.notificationOutbox.get(`${workspaceId}:${chatKey(chatId, event.sequence)}:${event.id}`)) return;
              if (Date.now() < expiresAt.getTime()) {
                let failed = error instanceof NotificationDeliveryError ? error.failedSubscriptions : failedSubscriptions;
                failed ??= [];
                if (event.failedSubscriptions?.join() !== failed.join()) {
                  this.storage.notificationOutbox.put({...event, failedSubscriptions: failed});
                }
                failures.push(error);
                continue;
              }
              expired = true;
            }
          }
          if (this.#unreadWorkspaces.get(workspaceId) !== admission) return;
          let checkpoint = this.#readCursors.get(key);
          if (!checkpoint || checkpoint.deleted) return;
          if (expired) logger.warn("notification delivery expired", {
            event: "notification.delivery.expired", gadgetId: workspaceId, chatId, sequence: event.sequence,
          });
          this.ctx.storage.transactionSync(() => {
            this.storage.notificationOutbox.deleteRecord(event);
            // Lower positions can remain queued for failed devices after a later event completes.
            this.#storeCursor(this.#acknowledgeNotification(checkpoint, event));
          });
        }
        if (failures.length) throw failures[0];
      });
    } finally {
      if (hadNotifications || this.#notificationChats.has(key)) await this.#armExpirySweep();
    }
  }

  /** Read inbox rows directly from the user's local projection. */
  async getUnreadThreads(): Promise<UnreadThread[]> {
    return [...this.#readCursors.values()]
      .filter(cursor => this.#hasWorkspace(cursor.workspaceId) && !cursor.deleted && cursor.unreadCount > 0 && this.#chatNotificationsEnabled(cursor))
      .map(cursor => this.#unreadThread(cursor))
      .toSorted((a, b) => (b.latestActivityAt?.getTime() ?? 0) - (a.latestActivityAt?.getTime() ?? 0) ||
        a.chatTitle.localeCompare(b.chatTitle) || a.workspaceId.localeCompare(b.workspaceId) || a.chatId - b.chatId);
  }

  /** Only tracked private state for this workspace; its ordinary thread list stays source-owned. */
  async getWorkspaceUnreadState(workspaceId: string): Promise<ChatReadState[]> {
    if (!this.#hasWorkspace(workspaceId)) return [];
    return [...this.#readCursors.values()]
      .filter(cursor => cursor.workspaceId === workspaceId && !cursor.deleted)
      .map(cursor => this.#readState(cursor));
  }

  /** Rollups are calculated from the same hydrated rows as live badge updates. */
  async getUnreadSummary(): Promise<UserUnreadSummary> {
    return this.#unreadSummary();
  }

  #unreadSummary(): UserUnreadSummary {
    let workspaces = new Map<string, WorkspaceUnreadSummary>();
    let unreadChatCount = 0, unreadMessageCount = 0;
    for (let cursor of this.#readCursors.values()) {
      if (!this.#hasWorkspace(cursor.workspaceId) || cursor.deleted || cursor.unreadCount <= 0 ||
          !this.#chatNotificationsEnabled(cursor)) continue;
      unreadChatCount++;
      unreadMessageCount += cursor.unreadCount;
      let summary = workspaces.get(cursor.workspaceId) ??
        {workspaceId: cursor.workspaceId, unreadChatCount: 0, unreadMessageCount: 0};
      summary.unreadChatCount++;
      summary.unreadMessageCount += cursor.unreadCount;
      workspaces.set(cursor.workspaceId, summary);
    }
    return {unreadChatCount, unreadMessageCount, workspaces: [...workspaces.values()]};
  }

  async subscribeToUnreadState(scope: UnreadStateScope, subscriber: RpcStub<UnreadStateSubscriber>): Promise<RpcStub<{}>> {
    return this.#unreadSubscribers.add(subscriber, listener => listener.updated(this.#unreadSnapshot(scope)), scope);
  }

  #unreadChanged(workspaceId?: string, chatId?: number): void {
    this.#queueBadge();
    let cursor = workspaceId === undefined || chatId === undefined ? undefined :
      this.#readCursors.get(`${workspaceId}:${chatId}`);
    let live = cursor && this.#hasWorkspace(cursor.workspaceId) && !cursor.deleted ? cursor : undefined;
    let chat = live ? this.#readState(live) : null;
    if (!this.#unreadSubscribers.size) return;
    let summary = this.#unreadSummary();
    let change = workspaceId === undefined || chatId === undefined ? undefined : {workspaceId, chatId,
      summary: {unreadChatCount: summary.unreadChatCount, unreadMessageCount: summary.unreadMessageCount,
        workspace: summary.workspaces.find(workspace => workspace.workspaceId === workspaceId) ??
          {workspaceId, unreadChatCount: 0, unreadMessageCount: 0}}};
    this.#unreadSubscribers.send((listener, scope) => {
      if (!change) return listener.updated(this.#unreadSnapshot(scope, summary));
      if (scope === "summary" || (scope !== "unread" && scope !== "recent" && scope.workspaceId !== change.workspaceId)) {
        return listener.summaryUpdated(change.summary);
      }
      if (scope === "recent") {
        return listener.chatUpdated(change.workspaceId, change.chatId, live?.head ? this.#unreadThread(live) : null, change.summary);
      }
      return listener.chatUpdated(change.workspaceId, change.chatId,
        scope === "unread" && (!chat?.unreadMessageCount || !chat.notificationsEnabled) ? null : chat, change.summary);
    });
  }

  // This version belongs to the existing push-service replacement protocol, not read state.
  #queueBadge(force = false): void {
    if (!this.env.NOTIFICATION_SERVICE_URL ||
        !Object.keys(this.storage.phoneNotificationSubscriptions.get()).length) return;
    let previous = this.storage.notificationBadge.get();
    let {unreadMessageCount} = this.#unreadSummary();
    if (!force && previous.count === unreadMessageCount) return;
    this.storage.notificationBadge.put({version: previous.version + 1,
      count: unreadMessageCount, retryAt: Math.min(previous.retryAt ?? Infinity, Date.now() + 1_000),
      expiresAt: Date.now() + NOTIFICATION_RETRY_LIFETIME_MS});
    this.ctx.waitUntil(this.#armExpirySweep());
  }

  async #flushBadge(): Promise<void> {
    let pending = this.storage.notificationBadge.get();
    if (pending.count === null || pending.retryAt === undefined) return;
    let now = Date.now();
    // Pending replacements from before expiry was introduced get one bounded retry window.
    let expiresAt = pending.expiresAt ?? now + NOTIFICATION_RETRY_LIFETIME_MS;
    if (expiresAt <= now) {
      this.storage.notificationBadge.put({version: pending.version, count: pending.count});
      await this.#armExpirySweep();
      return;
    }
    if (pending.retryAt > now) return;
    // Persist the retry before dispatch, so eviction or a lost ACK replays the same replacement.
    this.storage.notificationBadge.put({...pending, expiresAt, retryAt: Math.min(expiresAt, now + 30_000)});
    await this.#armExpirySweep();
    let store = this.storage.phoneNotificationSubscriptions;
    let {version, count} = pending;
    let results = await Promise.allSettled(Object.entries(store.get()).map(async ([deviceKey, subscriptionId]) => {
      if (!await deliverBadge(this.env, subscriptionId, version, count)) {
        let current = store.get();
        if (current[deviceKey] === subscriptionId) {
          delete current[deviceKey];
          store.put(current);
        }
      }
    }));
    let failed = false;
    for (let result of results) if (result.status === "rejected") {
      failed = true;
      logger.warn("unread badge delivery deferred", {event: "notification.badge.deferred", error: result.reason});
    }
    if (!failed && this.storage.notificationBadge.get().version === version) {
      this.storage.notificationBadge.put({version, count});
    }
    await this.#armExpirySweep();
  }

  /**
   * Called by a workspace when one of its chats changes (see `ChatMessageProgress`), or with null
   * when the chat was deleted. Saves the new unread count and
   * queues any notifications before returning, so the workspace can stop retrying. Notifications
   * are then delivered in the background, so a slow delivery never holds up the workspace.
   * `generation` is the workspace's stamp on what it sends: one from before a rollback this
   * account dropped the workspace's chats for is taken as delivered and changes nothing.
   */
  async messageArrived(workspaceId: string, chatId: number, progress: ChatMessageProgress | null,
      generation?: number): Promise<void> {
    if (!this.#hasWorkspace(workspaceId) || this.#discarded(workspaceId, generation)) return;
    let key = `${workspaceId}:${chatId}`;
    if (!progress) {
      let hadNotifications = this.#notificationChats.has(key);
      this.#forgetChat(workspaceId, chatId);
      if (hadNotifications) await this.#armExpirySweep();
      return;
    }
    let cursor = this.#cursor(workspaceId, chatId);
    if (cursor.deleted) return;
    // Preference-only rows aren't enrolled either. Wait for a new message or a read command.
    if (progress.firstMessageSequence === undefined && cursor.readThroughVisibleSequence === undefined) return;
    let readThroughVisibleSequence = cursor.readThroughVisibleSequence;
    if (readThroughVisibleSequence === undefined) {
      readThroughVisibleSequence = (progress.firstVisibleSequence ?? progress.latestVisibleSequence + 1) - 1;
      cursor = {...cursor,
        readThroughSequence: (progress.firstMessageSequence ?? 0) - 1,
        readThroughVisibleSequence,
        notifiedThroughSequence: this.#readCursors.has(key)
          ? cursor.notifiedThroughSequence : (progress.firstMessageSequence ?? 0) - 1};
    }
    if (progress.notificationBaseline !== undefined && progress.notificationBaseline >= cursor.notifiedThroughSequence) {
      cursor = {...cursor, notifiedThroughSequence: progress.notificationBaseline, notifiedEventIds: undefined};
    }
    let latest = Math.max(cursor.latestVisibleSequence ?? 0, progress.latestVisibleSequence);
    // Consume only a single own message when already caught up. Gaps/coalesced arrivals keep
    // the ordinary count: their other messages have not been read merely because the user sent.
    if ((cursor.latestVisibleSequence ?? readThroughVisibleSequence) === readThroughVisibleSequence &&
        latest === readThroughVisibleSequence + 1 &&
        progress.latestMessageAuthorId === this.storage.profile.get().id) {
      readThroughVisibleSequence = latest;
      cursor = {...cursor, readThroughSequence: progress.head.latestSequence, readThroughVisibleSequence};
    }
    // A head's state alone (`statusOnly`) goes on the latest message the user holds: their read
    // positions are paired with it, and Mark all read takes both from it.
    let head = !progress.statusOnly ? progress.head : cursor.head && withHeadState(cursor.head, progress.head);
    cursor = {...cursor, ...this.#mergeHead(cursor, {...progress, head}), latestVisibleSequence: latest,
      fanoutEnrolled: cursor.fanoutEnrolled === true ? true : progress.fanoutEnrolled ?? cursor.fanoutEnrolled,
      unreadCount: latest - readThroughVisibleSequence};
    let hadNotifications = this.#notificationChats.has(key);
    let changed = this.ctx.storage.transactionSync(() => {
      if (cursor.notificationsEnabled === false) {
        return this.#storeCursor(this.#skipChatNotifications(cursor,
          Math.max(progress.head.latestSequence, ...progress.notifications.map(event => event.sequence))));
      }
      let updated = cursor;
      for (let event of progress.notifications) {
        let eventKey = `${workspaceId}:${chatKey(chatId, event.sequence)}:${event.id}`;
        if (!this.#wasNotified(cursor, event) && !this.storage.notificationOutbox.get(eventKey)) {
          if (this.#chatAlertEnabled(cursor, event.kind)) {
            this.storage.notificationOutbox.put({...event, workspaceId, chatId,
              expiresAt: new Date(Date.now() + NOTIFICATION_RETRY_LIFETIME_MS)});
          } else {
            updated = this.#acknowledgeNotification(updated, event);
          }
        }
      }
      return this.#storeCursor(updated);
    });
    if (changed) this.#unreadChanged(workspaceId, chatId);
    if (hadNotifications || this.#notificationChats.has(key)) await this.#armExpirySweep();
    if (this.#notificationChats.has(key)) {
      this.ctx.waitUntil(this.#processChat(workspaceId, chatId).catch(error => {
        logger.warn("notification delivery deferred", {event: "notification.delivery.deferred", error});
      }));
    }
  }

  /** Mark the locally known heads in one workspace read, without waking the workspace. */
  async markWorkspaceRead(workspaceId: string): Promise<void> {
    this.#markRead(workspaceId);
  }

  /** Mark all locally known heads read; later source updates remain unread. */
  async markAllRead(): Promise<void> {
    this.#markRead();
  }

  #markRead(workspaceId?: string): void {
    let changed = false;
    for (let cursor of this.#readCursors.values()) {
      if ((workspaceId !== undefined && cursor.workspaceId !== workspaceId) ||
          !this.#hasWorkspace(cursor.workspaceId) || cursor.deleted || !cursor.unreadCount) continue;
      // No await: the head and paired read positions belong to the same source update.
      if (this.#storeCursor({...cursor, readThroughSequence: cursor.head!.latestSequence,
          readThroughVisibleSequence: cursor.latestVisibleSequence!, unreadCount: 0})) changed = true;
    }
    if (changed) this.#unreadChanged();
  }

  async #deliverNotifications(): Promise<void> {
    let results = await Promise.allSettled([...this.#notificationChats.values()]
      .map(({workspaceId, chatId}) => this.#processChat(workspaceId, chatId, true)));
    await this.#armExpirySweep();
    for (let result of results) if (result.status === "rejected") throw result.reason;
  }

  #forgetChat(workspaceId: string, chatId: number): void {
    this.ctx.storage.transactionSync(() => {
      for (let event of Array.from(this.storage.notificationOutbox.list({prefix: `${workspaceId}:${chatKeyPrefix(chatId)}`}))) {
        this.storage.notificationOutbox.deleteRecord(event);
      }
      // A tombstone fences delayed source retries, including after eviction, without a source
      // existence check. There is no undelete and the workspace never reuses a chat ID.
      this.#storeCursor({...this.#cursor(workspaceId, chatId), unreadCount: 0, deleted: true});
    });
    this.#unreadChanged(workspaceId, chatId);
  }

  /** Remove the listing and its accepted work before the source is destroyed; no callback read. */
  async workspaceRemoved(workspaceId: string): Promise<void> {
    await this.deleteWorkspace(workspaceId);
    await this.#armExpirySweep();
  }

  /**
   * Called by a workspace about to be rolled back (OverseerImpl.scheduleRollback()): drops
   * everything held of its chats, since the chat ids and sequences it follows are about to go
   * back. That is each chat's read positions, its place among the recent chats, the user's mute
   * of it and the tombstone of a deleted one, with the notifications queued for them. The listing
   * is kept, and each chat is tracked afresh from what the workspace next sends of it. A delivery
   * in flight is of a message about to be discarded, so the listing's lifetime ends here as it
   * does when the listing is removed: what was begun under it commits nothing to a chat tracked
   * afresh (see #processChat()). Chat state the workspace sent before this may still be on its
   * way, so the account takes none stamped before `generation` from now on (see #discarded()):
   * for a workspace it does not list too, for a time, since a first open may be what is on its
   * way.
   * The rollback gives each account until `deadline`, in milliseconds, and may be refused once
   * one has not answered by then, after which its workspace goes on: a call that arrives later
   * is refused here, dropping nothing.
   */
  async forgetWorkspaceUnread(workspaceId: string, deadline: number, generation: number)
      : Promise<void> {
    if (!(Date.now() <= deadline)) throw new Error("This rollback is no longer waiting.");
    // Kept for a workspace not listed too: a collaborator's first open, sent before this, may
    // arrive after it, and would list a workspace the rollback may no longer share with them.
    // For a time only, and with those that time has run out for dropped here.
    this.#dropLapsedChatFloors();
    let floor = this.storage.chatFloors.get(workspaceId)?.generation ?? generation;
    this.storage.chatFloors.put({workspaceId, generation: Math.max(floor, generation),
      ...!this.storage.gadgets.get(workspaceId) && {until: Date.now() + UNLISTED_FLOOR_MS}});
    let admission = this.#unreadWorkspaces.get(workspaceId);
    if (admission) {
      admission.abort();
      this.#unreadWorkspaces.set(workspaceId, new AbortController());
    }
    this.#forgetUnreadWorkspace(workspaceId);
    await this.#armExpirySweep();
  }

  /**
   * Called by a workspace this user owns as it is about to be rolled back
   * (OverseerImpl.scheduleRollback()): records when, for workspaceRolledBackAt(). Throws for a
   * workspace this account does not list as its own, so that no rollback goes unrecorded. The
   * record is pending: it counts from now on, since the restore may follow at any moment, but
   * takes the last rollback's place only once the platform has taken the restore
   * (keepWorkspaceRollbackUndo()), and is withdrawn if the rollback is refused instead
   * (withdrawWorkspaceRollback()). A call from an attempt that has since been given up on must
   * not land: it is refused once `deadline` has passed, in milliseconds, as
   * forgetWorkspaceUnread() is, and when a record of the same attempt or a later one is held,
   * by `generation` (see OverseerImpl.chatGeneration). Reachable only over the Workshop's
   * Durable Object binding.
   */
  async recordWorkspaceRollback(workspaceId: string, deadline: number, generation: number)
      : Promise<void> {
    let listing = this.storage.gadgets.get(workspaceId);
    if (!listing || listing.owner) throw new Error("This account does not own that workspace.");
    if (!(Date.now() <= deadline)) throw new Error("This rollback is no longer waiting.");
    let last = this.storage.workspaceRollbacks.get(workspaceId);
    if (!(generation > Math.max(last?.generation ?? -Infinity,
        last?.pending?.generation ?? -Infinity))) {
      throw new Error("A later rollback of this workspace has been recorded.");
    }
    this.storage.workspaceRollbacks.put(
        {...last, workspaceId, pending: {at: new Date(), generation}});
  }

  /**
   * Called by the workspace once the platform has taken the restore of the rollback attempt
   * `generation`: its pending record takes the last rollback's place, with `bookmark`, which
   * the platform gave for the state that restore replaces, so that the rollback can be undone
   * exactly (workspaceRollbackUndo()). `hooks` are the hooks that are on in that state, each by
   * its id and the identity it was bound with, which an undo leaves on. A call for any other
   * attempt than the one pending keeps nothing. Reachable only over the Workshop's Durable
   * Object binding.
   */
  async keepWorkspaceRollbackUndo(workspaceId: string, generation: number, bookmark: string,
      hooks: {id: number; binding?: string}[]): Promise<void> {
    let pending = this.storage.workspaceRollbacks.get(workspaceId)?.pending;
    if (pending?.generation === generation) {
      this.storage.workspaceRollbacks.put(
          {workspaceId, ...pending, undo: bookmark, undoHooks: hooks});
    }
  }

  /**
   * Called by the workspace when the rollback attempt `generation` is refused after it was
   * recorded: the pending record is dropped, so that the last rollback's stands as it did, with
   * the bookmark that undoes it. Reachable only over the Workshop's Durable Object binding.
   */
  async withdrawWorkspaceRollback(workspaceId: string, generation: number): Promise<void> {
    let record = this.storage.workspaceRollbacks.get(workspaceId);
    if (record?.pending?.generation !== generation) return;
    let {pending: _withdrawn, ...last} = record;
    if (last.at) this.storage.workspaceRollbacks.put(last);
    else this.storage.workspaceRollbacks.delete(workspaceId);
  }

  /**
   * When the workspace was last rolled back, or null if it never was: what its Overseer cannot
   * know of itself, since a rollback puts back everything it stores. A rollback still pending
   * counts: its restore may already have happened. Asked only by OverseerImpl.rolledBackAt(),
   * over the Workshop's Durable Object binding; it reads one value and writes nothing.
   */
  async workspaceRolledBackAt(workspaceId: string): Promise<Date | null> {
    let record = this.storage.workspaceRollbacks.get(workspaceId);
    return (record?.pending ?? record)?.at ?? null;
  }

  /**
   * What undoes the workspace's last rollback: when it was recorded, the bookmark of the state
   * it replaced, and the hooks on in that state (see keepWorkspaceRollbackUndo()). Null when it was never rolled back, when no bookmark was kept for the
   * last time, and while a later rollback is pending, which may have happened. Asked only by
   * OverseerImpl.scheduleRollback(), over the Workshop's Durable Object binding; it writes
   * nothing.
   */
  async workspaceRollbackUndo(workspaceId: string)
      : Promise<{at: Date; bookmark: string; hooks?: {id: number; binding?: string}[]} | null> {
    let record = this.storage.workspaceRollbacks.get(workspaceId);
    return !record?.at || record.pending || record.undo === undefined ? null
        : {at: record.at, bookmark: record.undo, hooks: record.undoHooks};
  }

  #forgetUnreadWorkspace(workspaceId: string): void {
    let cursors = [...this.#readCursors.values()].filter(cursor => cursor.workspaceId === workspaceId);
    this.ctx.storage.transactionSync(() => {
      if (cursors.length) this.storage.chatReadCursors.byWorkspace.delete(workspaceId);
      for (let event of Array.from(this.storage.notificationOutbox.list({prefix: `${workspaceId}:`}))) {
        this.storage.notificationOutbox.deleteRecord(event);
      }
    });
    if (cursors.length) this.#unreadChanged();
  }

  /**
   * Offer a notification to visible clients, otherwise use push. The caller advances its
   * notifiedThroughSequence only once this delivery succeeds or policy intentionally skips it.
   */
  async publishNotification(notification: UserNotification,
      retryUntil = Date.now() + NOTIFICATION_ATTEMPT_TIMEOUT_MS, retrySubscriptions?: string[], sequence?: number): Promise<void> {
    let chatEnabled = () => {
      let cursor = this.#readCursors.get(`${notification.workspaceId}:${notification.chatId}`);
      if (cursor && (cursor.deleted || !this.#chatAlertEnabled(cursor, notification.kind))) return false;
      // A mute may have consumed this queued event while a browser was deciding whether to show it.
      return sequence === undefined || !!this.storage.notificationOutbox.get(
        `${notification.workspaceId}:${chatKey(notification.chatId, sequence)}:${notification.id}`);
    };
    if (!chatEnabled()) return;
    let mute = this.storage.gadgets.get(notification.workspaceId)?.notificationMute;
    if (notification.kind === "taskCompleted" && mute &&
        ("indefinite" in mute || mute.until.getTime() > Date.now())) {
      return;
    }
    let stores = [this.storage.phoneNotificationSubscriptions, this.storage.browserNotificationSubscriptions];
    let subscriptions = stores.flatMap(store => Object.entries(store.get())
      .filter(([, id]) => retrySubscriptions === undefined || retrySubscriptions.includes(id))
      .map(([deviceKey, subscriptionId]) => ({store, deviceKey, subscriptionId})));
    let attemptUntil = Math.min(retryUntil, Date.now() + NOTIFICATION_ATTEMPT_TIMEOUT_MS);
    let admission = this.#unreadWorkspaces.get(notification.workspaceId);
    let controller = new AbortController();
    let deadline = setTimeout(() => controller.abort(
      new DOMException("Notification delivery attempt timed out.", "TimeoutError")),
      Math.max(1, attemptUntil - Date.now()));
    let signal = AbortSignal.any([controller.signal,
      ...(admission ? [admission.signal] : [])]);
    try {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let acknowledged = retrySubscriptions === undefined && await Promise.race([
        Promise.any(this.#notificationSubscribers.call(listener => listener.notify(notification)))
            .then(() => true, () => false),
        new Promise<boolean>(resolve => {
          timeout = setTimeout(() => resolve(false), Math.max(1, Math.min(3_000, attemptUntil - Date.now())));
        }),
      ]).finally(() => clearTimeout(timeout));
      if (acknowledged || !chatEnabled()) return;
      signal.throwIfAborted();
      if (Date.now() >= attemptUntil) throw new Error("Notification delivery attempt timed out.");
      let results = await Promise.allSettled(subscriptions.map(async ({store, deviceKey, subscriptionId}) => {
        if (await deliver(this.env, this.#notificationSubject, subscriptionId, notification, signal)) return;
        // Retire only the failed subscription, preserving a registration made during delivery.
        let { [deviceKey]: current, ...others } = store.get();
        if (current === subscriptionId) store.put(others);
      }));
      let failed = subscriptions.filter((_, index) => results[index].status === "rejected");
      if (failed.length) {
        let failure = results.find(result => result.status === "rejected")!;
        throw new NotificationDeliveryError(failed.map(({subscriptionId}) => subscriptionId), failure.reason);
      }
    } catch (error) {
      if (error instanceof NotificationDeliveryError) throw error;
      throw new NotificationDeliveryError(subscriptions.map(({subscriptionId}) => subscriptionId), error);
    } finally {
      clearTimeout(deadline);
    }
  }

  async changePassword(oldHash: Uint8Array, newHash: Uint8Array): Promise<void> {
    let actualHashHash = this.storage.passwordHashHash.get();
    if (!actualHashHash) {
      throw new Error("This account does not use password login.");
    }

    let oldHashHash = new Uint8Array(await crypto.subtle.digest('SHA-256', oldHash));
    if (!bytesEqual(oldHashHash, actualHashHash)) {
      throw new Error("Incorrect password.");
    }

    let newHashHash = new Uint8Array(await crypto.subtle.digest('SHA-256', newHash));
    this.storage.passwordHashHash.put(newHashHash);
  }

  async whoami(): Promise<AiChatAuthorInfo> {
    return this.storage.profile.get();
  }

  /** Like whoami(), but returns null if the account was never initialized. */
  async whoamiIfExists(): Promise<AiChatAuthorInfo | null> {
    if (!this.storage.created.get()) {
      return null;
    }
    return this.storage.profile.get();
  }

  /**
   * Mint a deployment admin's read-only view of this account (AdminUserView), for
   * AdminApiImpl.inspectUser(): reachable only over the Workshop's Durable Object binding, never
   * through a capability a user holds.
   *
   * Refuses (`userNotFound`) an account never created, before anything else and writing nothing:
   * reaching this object by a name no one signed up with creates no account. `reason` and `terms`
   * arrive validated (see AdminApiImpl.inspectUser()).
   *
   * The open is the view's first call ("inspectUser"): it passes the view's checks (a caller no
   * longer an admin is refused unrecorded), is recorded as refused and throws `accessOff` while
   * the deployment's level is "off", and is otherwise recorded in the deployment-wide log before
   * the view is returned; a record that cannot be written refuses the open.
   *
   * Nothing is written to this object, no session starts, the directory is not synced, no alarm
   * is set and no gatekeeper is called: the view is handed this object's store to read, and each
   * connected account without its gatekeeper stub. Waking the object still runs what its
   * constructor runs for any wake, which delivers notifications already queued and re-arms a
   * missing alarm.
   */
  async openForAdmin(adminId: string, reason: string, sessionId: string, terms: AdminViewTerms)
      : Promise<AdminUserView> {
    if (!this.storage.created.get()) {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.userNotFound);
    }

    let view = await openAdminUserView({
      // A function, so that the view reads this object's environment at each use.
      env: () => this.env,
      storage: this.storage,
      audits: this.ctx.exports.AdminAuditDurableObject,
      // The stub is dropped here, so the view never holds one.
      connectedAccounts: () => Array.from(
          this.#connectedAccountRecords(), ({ account: _account, ...record }) => record),
      nextAlarm: () => this.ctx.storage.getAlarm(),
    }, adminId, reason, sessionId, terms);
    logger.info("admin user view opened", { event: "admin.user.view.opened" });
    return view;
  }

  /**
   * Called by the overseer every time a collaborator opens a shared workspace.
   * Creates the record on first open; updates lastActive on subsequent opens.
   *
   * `role` is cached so listings built from this DO can offer the actions it permits without
   * reopening the workspace to ask. Presentation only: every operation is still authorized by the
   * Overseer when attempted.
   *
   * `notificationBaselines` are the chat starting points a "build" collaborator's first admission
   * seeds, or null where the workspace withheld them (see OverseerImpl.mayReadChatState): the
   * listing is then recorded without them, still owed to a later open, which seeds them without
   * resetting the read horizons or notification receipts of chats tracked meanwhile. A listing
   * paused for chat access (WorkspaceMetadata.chatAccessRequired) is owed them so too, for chats
   * begun while it was.
   *
   * `listingRev` is the workspace's listing revision as of the access check that admitted them,
   * which raises the floor of the revisions syncWorkspaceListing() takes parts from: one read
   * before it may have been read under access since revoked or narrowed. It orders `title` too:
   * a write that arrives after a listing newer than it leaves the title that listing brought.
   */
  async recordSharedWorkspaceOpen(
      workspaceId: string, title: string, ownerProfile: AiChatAuthorInfo, role: CollaboratorRole,
      notificationBaselines: ChatAdmissionBaseline[] | null, listingRev?: number,
      generation?: number
  ): Promise<void> {
    let record = this.storage.gadgets.get(workspaceId);
    if (record && !record.owner) {
      throw new Error("User owns this workspace; it's not shared with them.");
    }
    // An open from before a rollback is of what it discarded, its role and its starting points
    // alike, and may arrive after the restored workspace has recorded one: nothing of it is
    // taken (see #discarded()).
    if (this.#discarded(workspaceId, generation)) return;
    let firstAdmission = !record || record.role !== "build" || record.chatSeedPending === true;
    let seedPending = role === "build" && firstAdmission && !notificationBaselines;
    let taken = this.storage.listingRevs.get(workspaceId)?.rev;
    let now = new Date();
    if (record) {
      // Already tracked -- update lastActive and cached fields.
      record.lastActive = now;
      if (listingRev === undefined || taken === undefined || listingRev >= taken) record.title = title;
      record.owner = ownerProfile;
      record.role = role;
      if (seedPending) record.chatSeedPending = true;
      else delete record.chatSeedPending;
      this.storage.gadgets.put(record);
    } else {
      // First time opening this shared workspace.
      this.storage.gadgets.put({
        id: workspaceId,
        title,
        owner: ownerProfile,
        role,
        created: now,
        lastActive: now,
        ...(seedPending ? {chatSeedPending: true as const} : {}),
      });
    }
    if (listingRev !== undefined) {
      this.storage.listingRevs.put({workspaceId, rev: Math.max(taken ?? listingRev, listingRev)});
    }
    if (role === "use") this.#forgetUnreadWorkspace(workspaceId);
    else {
      let changed = false;
      this.ctx.storage.transactionSync(() => {
        for (let baseline of notificationBaselines ?? []) {
          let cursor = this.#readCursors.get(`${workspaceId}:${baseline.chatId}`);
          if (cursor?.deleted || (!firstAdmission && cursor?.readThroughVisibleSequence === undefined)) continue;
          let visible = baseline.readThroughVisibleSequence ?? 0;
          if (!cursor || cursor.readThroughVisibleSequence === undefined) {
            // A preference-only row already holds a receipt (see setChatNotificationsEnabled): the
            // seed starts read tracking and keeps that receipt unless its starting point is later.
            let receipt = cursor && cursor.notifiedThroughSequence >= baseline.notifiedThroughSequence
              ? {notifiedThroughSequence: cursor.notifiedThroughSequence,
                ...(cursor.notifiedEventIds ? {notifiedEventIds: cursor.notifiedEventIds} : {})}
              : {notifiedThroughSequence: baseline.notifiedThroughSequence};
            this.#storeCursor({workspaceId, chatId: baseline.chatId,
              head: baseline.head, headUpdatedAt: baseline.headUpdatedAt,
              notificationsEnabled: cursor?.notificationsEnabled,
              hasParticipated: cursor?.hasParticipated === true ? true : baseline.hasParticipated,
              readThroughSequence: baseline.notifiedThroughSequence, readThroughVisibleSequence: visible,
              latestVisibleSequence: visible, unreadCount: 0, ...receipt});
            changed = true;
          } else {
            let latest = Math.max(visible, cursor.latestVisibleSequence ?? 0);
            changed = this.#storeCursor({...cursor, ...this.#mergeHead(cursor, baseline), latestVisibleSequence: latest,
              unreadCount: latest - cursor.readThroughVisibleSequence}) || changed;
          }
        }
      });
      if (changed) this.#unreadChanged();
      await this.#armExpirySweep();
    }
  }

  /**
   * Updates the presentation-only role cached for a shared workspace listing. Authorization still
   * comes from the Overseer's live sharing graph; this only keeps the listing's available actions
   * accurate after a collaborator is downgraded. `generation` is the workspace's stamp on what
   * it sends: a change from before a rollback this account dropped the workspace's chats for
   * changes nothing (see #discarded()).
   */
  async updateSharedWorkspaceRole(workspaceId: string, role: CollaboratorRole,
      generation?: number): Promise<void> {
    let record = this.storage.gadgets.get(workspaceId);
    if (!record?.owner || this.#discarded(workspaceId, generation)) return;
    record.role = role;
    // Only "build" listings are paused for chat access (see syncWorkspaceListing()).
    if (role === "use") delete record.chatAccessRequired;
    this.storage.gadgets.put(record);
    if (role === "use") this.#forgetUnreadWorkspace(workspaceId);
  }

  /**
   * Forgets a workspace shared with this user: drops it from their workspace listing and its outputs
   * from their Outputs index. Called both when the user dismisses it and when their access is
   * revoked (Overseer.refreshAffectedCollaboratorListings()); it grants and revokes nothing. A
   * revocation carries the workspace's `generation`, and one from before a rollback this account
   * dropped the workspace's chats for forgets nothing (see #discarded()).
   */
  async forgetSharedWorkspace(workspaceId: string, generation?: number): Promise<void> {
    let record = this.storage.gadgets.get(workspaceId);
    if (record && record.owner && !this.#discarded(workspaceId, generation)) {
      this.storage.gadgets.delete(workspaceId);
      this.storage.outputs.byWorkspace.delete(workspaceId);
      this.#forgetUnreadWorkspace(workspaceId);
    }
  }

  async setOwnDisplayName(name: string): Promise<void> {
    let profile = this.storage.profile.get();
    profile.name = name;
    this.storage.profile.put(profile);
    this.storage.profileRev.put(this.storage.profileRev.get() + 1);
    this.#syncDirectory(false);
  }

  async setOwnCommitEmail(email: string | null): Promise<void> {
    let profile = this.storage.profile.get();
    if (email === null) {
      delete profile.commitEmail;
    } else {
      validateCommitEmail(email);
      profile.commitEmail = email;
    }
    this.storage.profile.put(profile);
  }

  // --- The account-wide admin access grant ---
  //
  // One record, in this account alone, that lets deployment admins read the content of every
  // workspace the user owns. It is the user's own record: none of these methods writes to the
  // admin audit log, and nothing bounds how often the grant is given or renewed.
  //
  // A grant given with a feedback report is shown by that report, from a copy the feedback report
  // store keeps: the account tells the store of the grant once it is stored, and of each change
  // to it afterwards. The account's record is the authority; the copy is a display.

  /** The account-wide grant while isAdminGrantLive(), else null: what a workspace asks when an
   * admin's call needs content and its own storage holds no live grant. It reads one stored
   * value and writes nothing. */
  async liveAccountAdminGrant(): Promise<AdminAccessGrant | null> {
    let grant = this.storage.accountAdminGrant.get();
    return grant && isAdminGrantLive(grant) ? grant : null;
  }

  /** AuthenticatedApi.getAccountAdminGrant(). An ended grant kept for as long as the admin audit
   * log keeps its records is deleted here. */
  async getAccountAdminGrant(): Promise<AdminAccessGrant | null> {
    let policy = adminAccessPolicy(await readAdminConfig(this.env), this.env);
    let grant = this.storage.accountAdminGrant.get();
    if (!grant || !isAdminGrantPrunable(grant, policy.retentionDays)) return grant;
    this.storage.accountAdminGrant.put(null);
    return null;
  }

  // What the feedback report store is told of `grant` (FeedbackReportsDurableObject.noteGrant()):
  // with `reportId`, to link that report to it; without, to update the copy reports already show.
  async #noteReportGrant(grant: AdminAccessGrant, reportId?: string): Promise<void> {
    let { id, scope, expiresAt, revokedAt: endedAt } = grant;
    await this.feedbackReports.getByName("").noteGrant(
        this.storage.profile.get().id, { id, scope, expiresAt, endedAt }, reportId);
  }

  // Tells the reports `grant` was given with, if any, what the grant says now. The change is
  // already stored, so a failure is logged and never thrown: the reports' copy stays behind
  // until revokeAccountAdminAccess() is called again, or the ended grant is replaced. It tells
  // them while feedback reports are off too, which the store takes, so that a report shows the
  // grant's true end once they are back on.
  async #syncReportGrant(grant: AdminAccessGrant): Promise<void> {
    if (grant.reportId === undefined) return;
    try {
      await this.#noteReportGrant(grant);
    } catch (error) {
      logger.warn("failed to update a feedback report's copy of its grant", {
        event: "feedback.report.grant.sync.failed", error,
      });
    }
  }

  /**
   * AuthenticatedApi.grantAccountAdminAccess(). A live grant is renewed under its id; an ended
   * one is replaced by a fresh grant, and tells the reports it was given with of its end once
   * more first, since the account keeps one record and nothing could send that end afterwards.
   *
   * `reportId` links a feedback report of the user's to the grant, which keeps the last report it
   * was given with. The store is asked before anything is stored, so a report that could not
   * show the grant refuses the call (`notFound`: one that names a workspace its reporter does
   * not own among them, which the grant would not cover), and the link is made only once the
   * grant is stored. If the link then fails, a grant this call gave is ended and the error is
   * thrown; one it renewed stays renewed, since ending it would take away access given before,
   * and goes back to the report it named before. A renewed grant that named none keeps this
   * call's report: the store can have made the link and lost its answer, and only a grant that
   * names a report tells the store of its changes. The reports that show the grant take its end
   * or its later end: a call made meanwhile can have linked one to a grant this call gave.
   */
  async grantAccountAdminAccess(reportId?: string): Promise<AdminAccessGrant> {
    if (reportId !== undefined && !feedbackReportsEnabled(this.env)) {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.off);
    }
    let policy = adminAccessPolicy(await readAdminConfig(this.env), this.env);
    if (policy.access !== "content") {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.contentOff);
    }
    // Only the stored grant can tell its reports of its end, and an ended one is about to be
    // replaced: a report whose copy missed the end is told here, and can then take the fresh one.
    let last = this.storage.accountAdminGrant.get();
    if (last && !isAdminGrantLive(last)) await this.#syncReportGrant(last);
    let profile = this.storage.profile.get();
    if (reportId !== undefined) {
      let live = await this.liveAccountAdminGrant();
      await this.feedbackReports.getByName("").checkGrantLink(
          profile.id, reportId, { scope: "account", grantId: live?.id });
    }
    // Nothing is awaited from here until the grant is put.
    let stored = this.storage.accountAdminGrant.get();
    // The live grant with its later end, still naming the report it named before.
    let renewed = stored && isAdminGrantLive(stored)
        ? {...stored, expiresAt: new Date(Date.now() + ADMIN_GRANT_LIFETIME_SECONDS * 1000)}
        : undefined;
    let grant = renewed ?? newAdminGrant({source: "owner", scope: "account", grantedBy: profile});
    if (reportId !== undefined) grant = {...grant, reportId};
    this.storage.accountAdminGrant.put(grant);
    if (reportId === undefined) {
      await this.#syncReportGrant(grant);
      return grant;
    }
    try {
      await this.#noteReportGrant(grant, reportId);
    } catch (error) {
      // The link failed, or was made and its answer lost. A grant this call gave is ended, so
      // that the caller is never told the call failed while a grant it gave stays live. One it
      // renewed stays renewed: it names the report it named before again, unless a later call
      // linked another. One that named no report keeps this call's, so that a link the store
      // did make still takes the grant's later changes; where it made none, those are updates
      // of no row. Either way the reports that show the grant are told what it says: a later
      // call can have linked one to a grant this call gave.
      let kept = this.storage.accountAdminGrant.get();
      if (kept?.id === grant.id && isAdminGrantLive(kept)) {
        if (!renewed) {
          kept = {...kept, revokedAt: new Date(), revokedBy: namedUser(profile)};
        } else if (kept.reportId === reportId && renewed.reportId !== undefined) {
          kept = {...renewed, expiresAt: kept.expiresAt};
        }
        this.storage.accountAdminGrant.put(kept);
        await this.#syncReportGrant(kept);
      }
      throw error;
    }
    return grant;
  }

  /** AuthenticatedApi.revokeAccountAdminAccess(). It reads no admin configuration, so a grant
   * can be ended whatever the deployment's level. With no live grant it stores nothing, and
   * sends the end of the last one to the reports it was given with again: a report whose copy
   * missed the end is put right by ending the grant again. */
  async revokeAccountAdminAccess(): Promise<void> {
    let grant = this.storage.accountAdminGrant.get();
    if (!grant) return;
    if (isAdminGrantLive(grant)) {
      grant = {...grant, revokedAt: new Date(), revokedBy: namedUser(this.storage.profile.get())};
      this.storage.accountAdminGrant.put(grant);
    }
    await this.#syncReportGrant(grant);
  }

  async listModels(kind: ModelKind = "language"): Promise<AiChatAuthorInfo[]> {
    let models = await getGatewayModels(this.env);
    let result: AiChatAuthorInfo[] = [];

    // When AI Gateway mode is active, include the gateway models the deployment offers.
    if (models) {
      result.push(...models.list(kind));
    }

    // Also include user-configured models, where users may add their own, skipping any that a
    // gateway model shadows, whatever its mode (see #resolveModel()).
    if (models && !models.userModels) return result;
    for (let model of this.storage.aiModels.list()) {
      if (!models?.get(model.profile.id) &&
          modelKind(model.config.provider, model.config.model) === kind) {
        result.push(model.profile);
      }
    }
    return result;
  }

  async addModel(profile: AiChatAuthorInfo, config: RedactedAiModelConfig,
                 copySecretsFrom?: string): Promise<void> {
    let models = await getGatewayModels(this.env);
    models?.refuseUserModel();
    let source: AiModelConfig | undefined;
    if (copySecretsFrom !== undefined) {
      source = this.#getHandAddedModel(copySecretsFrom, models).config;
    }
    // A gateway model, whatever its mode, would shadow the new model and leave it unreachable.
    if (this.storage.aiModels.get(profile.id) || models?.get(profile.id)) {
      throw new Error(`A model with ID "${profile.id}" already exists.`);
    }
    this.#putModel(profile, resolveWithheldSecrets(config, source), models);
  }

  async getModelConfig(id: string): Promise<{profile: AiChatAuthorInfo, config: RedactedAiModelConfig}> {
    let {profile, config} = this.#getHandAddedModel(id, await getGatewayModels(this.env));
    return {profile, config: redactModelConfig(config)};
  }

  async updateModel(profile: AiChatAuthorInfo, config: RedactedAiModelConfig): Promise<void> {
    let models = await getGatewayModels(this.env);
    models?.refuseUserModel();
    let stored = this.#getHandAddedModel(profile.id, models).config;
    if (config.provider !== stored.provider || config.model !== stored.model) {
      throw new Error("A model's provider and model ID can't be changed.");
    }
    this.#putModel(profile, resolveWithheldSecrets(config, stored), models);
  }

  /** The stored record of a model the user added, throwing for AI Gateway models. */
  #getHandAddedModel(id: string, models: GatewayModels | null): UserAiModelRecord {
    let record = this.storage.aiModels.get(id);
    // A stored model sharing a gateway model's ID is shadowed by it (see listModels()).
    if (!record || models?.get(id)) {
      throw new Error(`No such hand-added model: ${id}`);
    }
    return record;
  }

  #putModel(profile: AiChatAuthorInfo, config: AiModelConfig, models: GatewayModels | null) {
    if (models && !models.addableProviders.includes(config.provider)) {
      throw new Error(`Provider "${config.provider}" is not available in AI Gateway mode.`);
    }
    if (config.provider === "cloudflare-auto-router") {
      throw new Error("The Auto Router model runs only through an AI Gateway.");
    }
    for (let limit of [config.contextWindow, config.outputLimit]) {
      if (limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0)) {
        throw new Error("Token limits must be positive integers.");
      }
    }

    // capnweb-validate lets through properties that RedactedAiModelConfig omits, and these are a
    // deployment's to set on its own models.
    let {reasoning, compactionInputBudget, behavesLike, capabilities, ...own} = config;

    profile.type = "agent";
    this.storage.aiModels.put({profile, config: own});
  }

  async deleteModel(id: string): Promise<void> {
    // In AI Gateway mode, don't allow deleting the gateway's own models, whatever their mode.
    let model = (await getGatewayModels(this.env))?.get(id);
    if (model) throw new Error(`Cannot delete built-in model "${model.name}".`);

    this.storage.aiModels.delete(id);
  }

  async setQuickModel(id: string | null): Promise<void> {
    if (id !== null && isCloudflareLimitsEnabled(this.env)) {
      throw new Error("Quick tasks run on the deployment's own model while it applies " +
          "Cloudflare usage limits.");
    }
    this.storage.quickModel.put(id);
  }

  async getQuickModel(): Promise<null | string> {
    return this.#chosenQuickModel(await getGatewayModels(this.env))?.profile.id ?? null;
  }

  // The quick model the user chose, while it resolves. A gateway model is not stored here, so
  // the choice is looked up the way a chat's model is. Quick tasks are counted against no usage
  // limit, so a deployment that applies Cloudflare limits keeps them on its own quick model.
  #chosenQuickModel(models: GatewayModels | null): UserAiModelRecord | undefined {
    let id = this.storage.quickModel.get();
    if (!id || isCloudflareLimitsEnabled(this.env)) return undefined;
    return this.#resolveModel(id, models);
  }

  async getPreferredModel(): Promise<string | null> {
    return this.storage.preferredModel.get();
  }

  async setPreferredModel(id: string | null): Promise<void> {
    if (id !== null) {
      // Any model that resolves is accepted, hidden ones included (see
      // AuthenticatedApi.setPreferredModel()).
      if (!this.#resolveModel(id, await getGatewayModels(this.env))) {
        throw new Error(`No such model: ${id}`);
      }
    }
    this.storage.preferredModel.put(id);
  }

  async isOnboardingCompleted(): Promise<boolean> {
    return this.storage.onboardingCompleted.get();
  }

  async completeOnboarding(): Promise<void> {
    this.storage.onboardingCompleted.put(true);
  }

  // ---------------------------------------------------------------------------------------------
  // Cloudflare account connection (optional top-up flow).
  // ---------------------------------------------------------------------------------------------

  /**
   * Return the connected Cloudflare *gatekeeper* account stub, if any. The AI Gateway billing flow
   * narrows it to CloudflareGatekeeperUser to obtain a usable access token. Null if the user hasn't
   * connected (or signed in with) Cloudflare.
   */
  async getCloudflareGatekeeperAccount(): Promise<Fetcher<CloudflareGatekeeperUser> | null> {
    let nextAccountId = this.storage.nextAccountId.get();
    for (let id = 0; id < nextAccountId; id++) {
      let rec: ConnectedAccountRecord | undefined;
      try { rec = this.storage.connectedAccounts.get(id); } catch { continue; }
      if (rec && rec.vendorId === CLOUDFLARE_VENDOR_ID) {
        return rec.account as unknown as Fetcher<CloudflareGatekeeperUser>;
      }
    }
    return null;
  }

  /** The AI Gateway billing state (selected account + cached balance), or null if unset. */
  async getCloudflareBilling(): Promise<CloudflareBilling | null> {
    return this.storage.cloudflareBilling.get();
  }

  /** Update the cached credit balance for the billed account. */
  async updateCloudflareCredits(creditsRemaining: number | null): Promise<void> {
    let record = this.storage.cloudflareBilling.get() ?? {};
    record.creditsRemaining = creditsRemaining;
    record.creditsUpdatedAt = Date.now();
    this.storage.cloudflareBilling.put(record);
  }

  /**
   * Persist which Cloudflare account to bill. Clears the cached credit balance (it belonged to the
   * old account).
   */
  async setCloudflareAccountSelection(accountId: string, accountName?: string): Promise<void> {
    let record = this.storage.cloudflareBilling.get() ?? {};
    record.accountId = accountId;
    record.accountName = accountName;
    record.creditsRemaining = undefined;
    record.creditsUpdatedAt = undefined;
    this.storage.cloudflareBilling.put(record);
  }

  // ---------------------------------------------------------------------------------------------
  // Free-tier daily LLM-call counter (folded in from the former standalone RateLimitDO). Only used
  // when ENABLE_CLOUDFLARE_LIMITS is on. Single-threaded DO execution makes the read-modify-write
  // race-free; the window resets at UTC midnight when the stored day no longer matches.
  // ---------------------------------------------------------------------------------------------

  #dailyUsed(day: string): number {
    let record = this.storage.dailyLlmCount.get();
    return record && record.day === day ? record.count : 0;
  }

  /** Read the current daily quota state without counting a call. */
  async checkDailyLlmCount(limit: number): Promise<DailyQuotaResult> {
    let day = utcDayKey();
    let used = this.#dailyUsed(day);
    return { withinLimits: used < limit, remaining: Math.max(0, limit - used), limit, used,
             resetAt: nextUtcMidnightIso() };
  }

  /**
   * Atomically check the daily limit and, if within it, count one call. `withinLimits` is the
   * pre-count decision; `used`/`remaining` reflect the state AFTER counting. No-ops once exhausted,
   * so a blocked request never counts.
   */
  async consumeDailyLlmCall(limit: number): Promise<DailyQuotaResult> {
    let day = utcDayKey();
    let used = this.#dailyUsed(day);
    if (used >= limit) {
      return { withinLimits: false, remaining: 0, limit, used, resetAt: nextUtcMidnightIso() };
    }
    let newUsed = used + 1;
    this.storage.dailyLlmCount.put({ day, count: newUsed });
    return { withinLimits: true, remaining: Math.max(0, limit - newUsed), limit, used: newUsed,
             resetAt: nextUtcMidnightIso() };
  }

  /** DO NOT MAKE PUBLIC -- returns API keys. Pure read: call sites replay it across DO resets
   * via retryOnDoReset, so it must stay free of writes and side effects. */
  async getChatContext(modelId: string | null): Promise<UserChatContext> {
    let models = await getGatewayModels(this.env);
    let result: UserChatContext = {
      profile: this.storage.profile.get()
    };
    if (modelId) {
      result.aiModel = this.#resolveModel(modelId, models);
      if (!result.aiModel) {
        models?.refuseDisabled(modelId);
        // No gateway model has the ID, so a stored model with it is one the deployment keeps
        // users from running.
        let stored = this.storage.aiModels.get(modelId);
        if (stored) models?.refuseUserModel(stored.profile.name);
        throw new Error(`No such model: ${modelId}`);
      }
    }

    // Resolve the quick model (used for lightweight tasks like title generation): the user's
    // choice where it may be used (see #chosenQuickModel), else in AI Gateway mode the
    // deployment's own.
    let fallbackQuick = models?.gateway.getQuickModelConfig();
    if (fallbackQuick && models?.isDisabled(fallbackQuick.model)) {
      fallbackQuick = undefined;
    }
    result.quickModel = this.#chosenQuickModel(models)?.config ?? fallbackQuick;
    return result;
  }

  /**
   * Resolve a model ID the way chats do: a gateway model shadows a stored model with the same ID
   * whatever its mode, so a disabled one resolves to nothing rather than to the stored model. No
   * stored model resolves on a gateway deployment whose users may not add their own.
   */
  #resolveModel(id: string, models: GatewayModels | null): UserAiModelRecord | undefined {
    if (models?.get(id)) return models.resolve(id);
    return models && !models.userModels ? undefined : this.storage.aiModels.get(id);
  }

  async listWorkspaces(): Promise<WorkspaceMetadataWithTimestamps[]> {
    return this.#listWorkspaces();
  }

  #listWorkspaces(): WorkspaceMetadataWithTimestamps[] {
    let result: WorkspaceMetadataWithTimestamps[] = [];
    for (let workspace of this.storage.gadgets.list()) {
      let listing = workspaceListing(workspace);
      if (listing) result.push(listing);
    }
    return result;
  }

  /** See `AuthenticatedApi.subscribeToWorkspaces()`. */
  async subscribeToWorkspaces(subscriber: RpcStub<WorkspacesSubscriber>): Promise<RpcStub<{}>> {
    return this.#workspacesSubscribers.add(subscriber, listener => listener.snapshot(this.#listWorkspaces()));
  }

  // Tell subscribers of a listing that changed, as listWorkspaces() lists it: a workspace still
  // provisional is not listed, so it is added once it is fully created.
  #workspaceListingChanged(old: GadgetRecord | undefined, listing: GadgetRecord | undefined): void {
    if (!this.#workspacesSubscribers.size) return;
    let listed = listing ? workspaceListing(listing) : null;
    if (!listed && !(old && isFullyCreated(old))) return;
    let workspaceId = (listing ?? old)!.id;
    this.#workspacesSubscribers.send(listener => listener.updated(workspaceId, listed));
  }

  async updatePinned(workspaceId: string, pinned: boolean) {
    let record = this.storage.gadgets.get(workspaceId);
    if (!record) {
      throw new Error("No such workspace belonging to user.");
    }
    record.pinned = pinned;
    this.storage.gadgets.put(record);
  }

  /** The stored record of one of the user's workspaces, whose `created` the Overseer reads once to
   * date a workspace older than the directory. */
  async getWorkspace(id: string): Promise<GadgetRecord | null> {
    return this.storage.gadgets.get(id) || null;
  }

  async newWorkspace(id: string, title: string): Promise<void> {
    let created = new Date();
    this.storage.gadgets.put({id, title, created});
  }

  async setWorkspaceLastActive(id: string, time: Date, totalCost: number | undefined): Promise<void> {
    let workspace = this.storage.gadgets.get(id);
    if (workspace) {
      workspace.lastActive = time;
      if (totalCost) {
        workspace.totalCost = totalCost;
      }
      this.storage.gadgets.put(workspace);
    }
  }

  async deleteWorkspace(id: string): Promise<void> {
    this.storage.gadgets.delete(id);
    this.storage.outputs.byWorkspace.delete(id);
    this.storage.workspaceRollbacks.delete(id);
    this.#forgetUnreadWorkspace(id);
  }

  /**
   * Take what a workspace's Overseer mirrors into the user's account (see WorkspaceListing), sent
   * as each part changes and whenever the user opens the workspace, and retried until taken. Every
   * part is safe to take again, and one this account ignores is sent again when it next changes.
   *
   * Every part is taken only from a `listingRev` newer than any taken from this workspace before,
   * or than the floor recordSharedWorkspaceOpen() started a shared listing at. A listing no newer
   * was read no later than what this account holds, so it may hold what has gone since, or what
   * a narrowing took away: a push that timed out can arrive after the next.
   *
   * - `outputs` replace those recorded for the workspace; one the user no longer tracks (deleted,
   *   or a shared one they dismissed) has its entries dropped instead.
   * - `attention` and `hooks` are ignored for a workspace the user doesn't list, or only uses: the
   *   `gadgets` subscription drops them when either becomes true, so nothing here can outlive it.
   *   Each hook replaces the one held, or drops it when null; with `hooksFull`, those given
   *   replace every hook held.
   * - `chatAccess` replaces what the user must do before chats of a workspace shared with them as
   *   "build" update again (WorkspaceMetadata.chatAccessRequired, dropped when empty). The chat
   *   state held stays; a non-empty one has the next open that admits them seed the chats begun
   *   meanwhile (see recordSharedWorkspaceOpen()).
   * - `blueprintChanges` are taken for blueprints recorded as published from this workspace; a
   *   push racing a first publication finds none. They also bring the gadget a blueprint is
   *   published from to records stored before updateBlueprint() was sent it.
   * - `title` renames the workspace the user owns, and is mirrored into a shared listing.
   *   Presentation only there, like the cached role.
   * - `activity` updates the last-active time and cost of a workspace the user owns.
   */
  syncWorkspaceListing(workspaceId: string, listing: WorkspaceListing): void {
    let record = this.storage.gadgets.get(workspaceId);
    let taken = this.storage.listingRevs.get(workspaceId)?.rev;
    let newer = taken === undefined || listing.listingRev > taken;
    if (listing.outputs && newer) this.#putWorkspaceOutputs(workspaceId, listing.outputs);
    if (newer && (listing.attention || listing.hooks) && this.#hasWorkspace(workspaceId)) {
      // What changed of the hooks held, sent once the write has landed.
      let changed: {id: number; hook: BoundHookInfo | null}[] = [];
      this.ctx.storage.transactionSync(() => {
        if (listing.attention) this.storage.workspaceAttention.put({workspaceId, waiting: listing.attention});
        if (listing.hooksFull) {
          // Every hook bound: one held and not among them was unbound in a push this account missed.
          let bound = new Set(listing.hooks?.map(({id}) => id));
          for (let {hook: {id}} of Array.from(this.storage.workspaceHooks.byWorkspace.get(workspaceId))) {
            if (bound.has(id)) continue;
            this.storage.workspaceHooks.delete(`${workspaceId}:${id}`);
            changed.push({id, hook: null});
          }
        }
        for (let {id, hook} of listing.hooks ?? []) {
          if (hook) this.storage.workspaceHooks.put({workspaceId, hook});
          else this.storage.workspaceHooks.delete(`${workspaceId}:${id}`);
          changed.push({id, hook});
        }
      });
      if (listing.attention) {
        let summary = {workspaceId, waiting: listing.attention};
        this.#summarySubscribers.send(listener => listener.updated(workspaceId, summary));
      }
      for (let {id, hook} of changed) {
        this.#hookSubscribers.send(listener => listener.hookUpdated(workspaceId, id, hook));
      }
    }
    for (let {blueprintId, changes, gadgetId} of newer ? listing.blueprintChanges ?? [] : []) {
      let record = this.storage.blueprints.get(blueprintId);
      if (!record || record.gadgetId !== workspaceId) continue;
      let {unpublishedChanges: was, ...rest} = record;
      if (was?.code !== changes?.code || was?.bindings !== changes?.bindings || record.workpieceId !== gadgetId) {
        this.storage.blueprints.put({...rest, workpieceId: gadgetId, ...(changes ? {unpublishedChanges: changes} : {})});
      }
    }
    if (!record) return;
    if (newer) this.storage.listingRevs.put({workspaceId, rev: listing.listingRev});
    let updated = record;
    if (listing.title !== undefined && newer && record.title !== listing.title) {
      updated = {...updated, title: listing.title};
    }
    if (listing.look && newer &&
        (record.look?.shape !== listing.look.shape || record.look?.color !== listing.look.color)) {
      updated = {...updated, look: listing.look};
    }
    if (listing.activity && newer && !record.owner) {
      let {lastActive, totalCost} = listing.activity;
      updated = {...updated, lastActive, ...(totalCost ? {totalCost} : {})};
    }
    if (listing.chatAccess && newer && record.owner && record.role === "build" &&
        (listing.chatAccess.length || record.chatAccessRequired)) {
      let {chatAccessRequired: _was, ...rest} = updated;
      updated = listing.chatAccess.length
        ? {...rest, chatAccessRequired: listing.chatAccess, chatSeedPending: true} : rest;
    }
    if (updated !== record) this.storage.gadgets.put(updated);
  }

  // Replace the outputs recorded for one workspace, if the user lists it.
  #putWorkspaceOutputs(workspaceId: string, entries: WorkspaceOutputEntry[]): void {
    this.#pendingOutputBackfills.delete(workspaceId);
    this.storage.outputs.byWorkspace.delete(workspaceId);
    if (!this.storage.gadgets.get(workspaceId)) return;
    for (let entry of entries) {
      this.storage.outputs.put({...entry, workspaceId});
    }
    this.#workspaceOutputsChanged(workspaceId);
  }

  async listOutputs(): Promise<ListOutputsResult> {
    let catchingUp = await this.#backfillOutputs();
    return {outputs: this.#readOutputs(), catchingUp};
  }

  async subscribeToOutputs(subscriber: RpcStub<OutputsSubscriber>): Promise<RpcStub<{}>> {
    let catchingUp = !this.storage.outputsBackfilled.get();
    let lease = this.#outputSubscribers.add(subscriber,
      listener => listener.snapshot(this.#readOutputs(), !this.storage.outputsBackfilled.get()));
    // Where a listOutputs() caller asks again, a subscription drains the remaining pages itself
    // while anyone listens, then tells them the sweep has ended.
    if (catchingUp) {
      this.ctx.waitUntil(this.#outputsBackfill ??= (async () => {
        while (this.#outputSubscribers.size && await this.#backfillOutputs()) {}
        let outputs = this.#readOutputs();
        this.#outputSubscribers.send(listener => listener.snapshot(outputs, false));
      })().finally(() => { this.#outputsBackfill = undefined; }));
    }
    return lease;
  }

  // Pushes one workspace's outputs as stored once the write in progress is done: the `gadgets`
  // subscription calls this before its own write lands, and before a removal's outputs go.
  #workspaceOutputsChanged(workspaceId: string): void {
    if (!this.#outputSubscribers.size) return;
    queueMicrotask(() => {
      let outputs = this.#readOutputs(this.storage.outputs.byWorkspace.get(workspaceId));
      this.#outputSubscribers.send(listener => listener.updated(workspaceId, outputs));
    });
  }

  // Ask the user's pre-existing workspaces to populate the outputs index, once. Workspaces push as
  // they change and when opened, so only those predating the index need this.
  //
  // Sweeps one bounded page and reports whether more remains, rather than sweeping everything: a
  // first Outputs load must not wait on every workspace the user has ever created. The caller
  // drains the rest, so the list fills in while the page is open.
  //
  // Every caller that asks while a page is being read shares that read, and its result or failure:
  // two reads of one page at once would each discard the other's outputs and race on the cursor.
  #backfillOutputs(): Promise<boolean> {
    return this.#outputsBackfillPage ??= this.#backfillOutputsPage().finally(() => {
      this.#outputsBackfillPage = undefined;
    });
  }

  async #backfillOutputsPage(): Promise<boolean> {
    if (this.storage.outputsBackfilled.get()) return false;

    let startAfter = this.storage.outputsBackfillCursor.get() || undefined;
    let cursor = startAfter ?? "";
    let targets: string[] = [];
    let examined = 0;
    for (let gadget of this.storage.gadgets.list({startAfter, limit: OUTPUTS_BACKFILL_PAGE})) {
      ++examined;
      cursor = gadget.id;
      // A shared workspace is mirrored on open, not swept; a half-created one has nothing yet.
      if (!gadget.owner && isFullyCreated(gadget)) targets.push(gadget.id);
    }
    let done = examined < OUTPUTS_BACKFILL_PAGE;

    let ownerId = this.ctx.id.toString();
    let overseers = this.ctx.exports.OverseerDurableObject;
    let results = await Promise.allSettled(targets.map(async id => {
      this.#pendingOutputBackfills.add(id);
      try {
        let entries = await overseers.get(overseers.idFromString(id)).getOutputsForOwnerBackfill(ownerId);
        // A push that landed while this read was in flight is newer than what it read.
        if (entries && this.#pendingOutputBackfills.has(id)) this.#putWorkspaceOutputs(id, entries);
      } finally {
        this.#pendingOutputBackfills.delete(id);
      }
    }));

    let failureCount = 0;
    let firstError: unknown;
    for (let result of results) {
      if (result.status === "rejected") {
        if (failureCount === 0) firstError = result.reason;
        ++failureCount;
      }
    }

    if (failureCount > 0) {
      logger.warn("failed to backfill outputs for some workspaces", {
        event: "outputs.backfill.partial",
        failureCount,
        error: firstError,
      });
    }

    // Advance past workspaces that failed, rather than retrying them. The index is self-healing,
    // so one missed here reappears the moment it is touched, whereas holding the cursor lets a
    // single unwakeable workspace stall the sweep forever.
    if (done) {
      this.storage.outputsBackfilled.put(true);
    } else {
      this.storage.outputsBackfillCursor.put(cursor);
    }

    // A page where everything failed looks systemic, so stop draining and let the next visit pick
    // up from the next page: draining on would be a burst of doomed calls during an outage.
    if (failureCount > 0 && failureCount === targets.length) return false;
    return !done;
  }

  #dropWorkspaceSummary(workspaceId: string): void {
    if (this.storage.workspaceAttention.delete(workspaceId)) {
      this.#summarySubscribers.send(listener => listener.updated(workspaceId, null));
    }
    if (this.storage.workspaceHooks.byWorkspace.delete(workspaceId)) {
      this.#hookSubscribers.send(listener => listener.workspaceDropped(workspaceId));
    }
  }

  // Every workspace's summary held, as its Overseer sent it (see syncWorkspaceListing()), unless
  // no longer listed for building.
  #readWorkspaceSummaries(): WorkspaceSummary[] {
    return Array.from(this.storage.workspaceAttention.list()).filter(({workspaceId}) => this.#hasWorkspace(workspaceId));
  }

  async subscribeToWorkspaceSummaries(subscriber: RpcStub<WorkspaceSummarySubscriber>): Promise<RpcStub<{}>> {
    return this.#summarySubscribers.add(subscriber, listener => listener.snapshot(this.#readWorkspaceSummaries()));
  }

  // Every hook held, by workspace, unless no longer listed for building.
  #readWorkspaceHooks(): WorkspaceHooks[] {
    let byWorkspace = new Map<string, BoundHookInfo[]>();
    for (let {workspaceId, hook} of this.storage.workspaceHooks.list()) {
      if (!this.#hasWorkspace(workspaceId)) continue;
      let hooks = byWorkspace.get(workspaceId);
      if (hooks) hooks.push(hook);
      else byWorkspace.set(workspaceId, [hook]);
    }
    return Array.from(byWorkspace, ([workspaceId, hooks]) => ({workspaceId, hooks}));
  }

  async subscribeToWorkspaceHooks(subscriber: RpcStub<WorkspaceHooksSubscriber>): Promise<RpcStub<{}>> {
    return this.#hookSubscribers.add(subscriber, listener => listener.snapshot(this.#readWorkspaceHooks()));
  }

  updatePreferences(update: UserPreferencesUpdate): void {
    let preferences: UserPreferences = {...this.storage.preferences.get()};
    for (let [key, value] of Object.entries(update)) {
      if (value === null) delete preferences[key];
      else preferences[key] = value;
    }
    let size = 0;
    for (let [key, value] of Object.entries(preferences)) size += key.length + value.length;
    if (size > MAX_PREFERENCES_SIZE) {
      throw new Error(`Preferences may take at most ${MAX_PREFERENCES_SIZE} characters in all.`);
    }
    this.storage.preferences.put(preferences);
    this.#preferenceSubscribers.send(listener => listener.updated(preferences));
  }

  async subscribeToPreferences(subscriber: RpcStub<UserPreferencesSubscriber>): Promise<RpcStub<{}>> {
    return this.#preferenceSubscribers.add(subscriber, listener => listener.updated(this.storage.preferences.get()));
  }

  #isVisitTargetAlive(target: VisitTarget): boolean {
    const workspace = this.storage.gadgets.get(target.workspaceId);
    if (!workspace || !isFullyCreated(workspace)) return false;
    if (target.kind === "workspace") return workspace.role !== "use";
    return this.storage.outputs.get(`${target.workspaceId}:${target.workpieceId}`) !== undefined;
  }

  recordVisit(target: VisitTarget): void {
    if (!this.#isVisitTargetAlive(target)) return;
    const updated = recordVisitScore(
      this.storage.visitScores.get(),
      target,
      Date.now(),
      undefined,
      candidate => this.#isVisitTargetAlive(candidate),
    );
    if (updated) this.storage.visitScores.put(updated);
  }

  listFrequentVisits(limit?: number): FrequentVisit[] {
    return rankVisitScores(this.storage.visitScores.get(), Date.now(), target => this.#isVisitTargetAlive(target), limit);
  }

  #readOutputs(records: Iterable<WorkspaceOutputEntry & {workspaceId: string}> = this.storage.outputs.list()): OutputSummary[] {
    let result: OutputSummary[] = [];
    for (let output of records) {
      let workspace = this.storage.gadgets.get(output.workspaceId);
      if (!workspace || !isFullyCreated(workspace)) continue;
      result.push({
        workspaceId: output.workspaceId,
        workpieceId: output.workpieceId,
        ...(output.output ? {output: output.output} : {}),
        ...(output.look ? {look: output.look} : {}),
        title: output.title,
        workspaceTitle: workspace.title,
        created: output.created,
        lastActive: workspace.lastActive,
        ...(workspace.owner ? {owner: workspace.owner} : {}),
        ...(workspace.role ? {role: workspace.role} : {}),
      });
    }
    result.sort((a, b) => b.lastActive.getTime() - a.lastActive.getTime());
    return result;
  }

  // --- Blueprint methods (called by Overseer during propagation) ---

  async updateBlueprint(id: string, metadata: BlueprintMetadata, gadgetId: string,
      workpieceId: WorkpieceId): Promise<boolean> {
    let existing = this.storage.blueprints.get(id);
    // Preserve the featured bit across metadata-only/code updates, and what the workspace last
    // said of its changes, which it says again once this release is recorded there.
    let featured = existing?.featured === true;
    this.storage.blueprints.put({id, metadata, gadgetId, workpieceId, featured,
      ...(existing?.unpublishedChanges ? {unpublishedChanges: existing.unpublishedChanges} : {})});
    return featured;
  }

  async importBlueprint(id: string, metadata: BlueprintMetadata): Promise<void> {
    this.storage.libraryBlueprints.put({
      id,
      metadata,
      addedAt: new Date(),
      uploaded: true,
    });
  }

  async deleteBlueprint(id: string): Promise<void> {
    this.storage.blueprints.delete(id);
    this.storage.pinnedBlueprints.put(
      this.storage.pinnedBlueprints.get().filter(existing => existing !== id));
  }

  isBlueprintPinned(id: string): boolean {
    return this.storage.pinnedBlueprints.get().includes(id);
  }

  async setBlueprintPinned(id: string, pinned: boolean): Promise<void> {
    let pinnedBlueprints = this.storage.pinnedBlueprints.get().filter(existing => existing !== id);

    if (pinned) {
      if (!this.storage.blueprints.get(id) && !this.storage.libraryBlueprints.get(id)) {
        await this.addBlueprintToLibrary(id);
      }
      pinnedBlueprints.unshift(id);
    }

    this.storage.pinnedBlueprints.put(pinnedBlueprints);
  }

  async addBlueprintToLibrary(id: string): Promise<void> {
    let kvRecord = await readBlueprintKvRecord(this.env, id);
    if (!kvRecord) {
      throw new Error("Blueprint not found.");
    }

    let existing = this.storage.libraryBlueprints.get(id);
    if (existing) {
      existing.metadata = kvRecord.metadata;
      this.storage.libraryBlueprints.put(existing);
      return;
    }

    this.storage.libraryBlueprints.put({
      id,
      metadata: kvRecord.metadata,
      addedAt: new Date(),
      uploaded: false,
    });
  }

  async removeBlueprintFromLibrary(id: string): Promise<void> {
    let record = this.storage.libraryBlueprints.get(id);
    if (!record) {
      return;
    }

    if (record.uploaded) {
      await this.deleteOwnedBlueprint(id);
    } else {
      this.storage.libraryBlueprints.delete(id);
      await this.setBlueprintPinned(id, false);
    }
  }

  async isBlueprintInLibrary(id: string): Promise<{ uploaded: boolean } | null> {
    const record = this.storage.libraryBlueprints.get(id);
    if (!record) return null;
    return { uploaded: record.uploaded };
  }

  async deleteOwnedBlueprint(id: string): Promise<void> {
    if (isReservedBlueprintKey(id)) {
      throw new Error("Blueprint not found.");
    }

    let publishedRecord = this.storage.blueprints.get(id);
    let libraryRecord = this.storage.libraryBlueprints.get(id);
    let uploadedRecord = libraryRecord?.uploaded ? libraryRecord : undefined;
    let kvRecord = await readBlueprintKvRecord(this.env, id);

    if (!publishedRecord && !uploadedRecord && !kvRecord) {
      throw new Error("Blueprint not found.");
    }

    if (kvRecord) {
      if (kvRecord.ownerId !== this.ctx.id.toString()) {
        throw new Error("You don't own this blueprint.");
      }

      // Delete all R2 objects with the blueprint ID prefix.
      await deleteBlueprintContent(this.env, id);
      await this.env.BLUEPRINT_CONTENT.delete(`${BLUEPRINT_SCREENSHOT_R2_PREFIX}${id}`);

      // Delete from KV.
      await this.env.BLUEPRINTS.delete(id);
    }

    if (publishedRecord?.featured === true) {
      await this.adminSettings.getByName("").deleteFeaturedBlueprint(id);
    }

    if (publishedRecord) {
      this.storage.blueprints.delete(id);
    }
    if (uploadedRecord) {
      this.storage.libraryBlueprints.delete(id);
    }
    await this.setBlueprintPinned(id, false);
  }

  async isBlueprintFeatured(id: string): Promise<boolean | null> {
    let record = this.storage.blueprints.get(id);
    if (!record) {
      return null;
    }

    return record.featured === true;
  }

  async setBlueprintFeatured(id: string, featured: boolean): Promise<void> {
    let record = this.storage.blueprints.get(id);
    if (!record) {
      throw new Error("No such blueprint.");
    }

    record.featured = featured;
    this.storage.blueprints.put(record);
  }

  getBlueprint(id: string): BlueprintUserSummary | null {
    let record = this.storage.blueprints.get(id);
    return record ? this.blueprintSummary(record, new Set(this.storage.pinnedBlueprints.get())) : null;
  }

  async listBlueprints(): Promise<BlueprintUserSummary[]> {
    return this.#listBlueprints();
  }

  #listBlueprints(): BlueprintUserSummary[] {
    let result: BlueprintUserSummary[] = [];
    let pinnedBlueprintIds = new Set(this.storage.pinnedBlueprints.get());
    for (let record of this.storage.blueprints.list()) {
      result.push(this.blueprintSummary(record, pinnedBlueprintIds));
    }
    result.sort((a, b) => b.lastUpdated.valueOf() - a.lastUpdated.valueOf());
    return result;
  }

  private blueprintSummary(record: BlueprintUserRecord, pinnedBlueprintIds: Set<string>,
      source = this.blueprintSource(record)): BlueprintUserSummary {
    return {
      id: record.id,
      title: record.metadata.title,
      description: record.metadata.description,
      source,
      version: record.metadata.version,
      lastUpdated: record.metadata.lastUpdated,
      pinned: pinnedBlueprintIds.has(record.id) || undefined,
      metadata: record.metadata,
      screenshotUrl: blueprintScreenshotUrl(record.id, record.metadata),
      ...(record.unpublishedChanges && source.type === "workspace" ? {unpublishedChanges: record.unpublishedChanges} : {}),
    };
  }

  // A blueprint with no `gadgetId` was added to the library rather than published from one of this
  // user's workspaces; one whose workspace is no longer registered here was published from a
  // workspace that has since been deleted.
  private blueprintSource(record: BlueprintUserRecord): BlueprintSource {
    if (!record.gadgetId) return { type: "imported" };
    let workspace = this.storage.gadgets.get(record.gadgetId);
    if (!workspace) return { type: "deletedWorkspace" };
    return { type: "workspace", workspaceId: record.gadgetId, workspaceTitle: workspace.title,
      ...(record.workpieceId !== undefined ? {gadgetId: record.workpieceId} : {}) };
  }

  // Own blueprint subscribers follow the record, pins, and the workspace it was published from.
  // Storage subscribers run before the write, so use the incoming record instead of rereading it.
  #initializeBlueprintTracking(): void {
    let changed = (record: BlueprintUserRecord) => {
      if (!this.#ownBlueprintSubscribers.size) return;
      this.#ownBlueprintChanged(record.id, this.blueprintSummary(record, new Set(this.storage.pinnedBlueprints.get())));
    };
    this.storage.blueprints.subscribe({
      add: changed,
      update: (_old, record) => changed(record),
      remove: record => this.#ownBlueprintChanged(record.id, null),
    });
    this.storage.pinnedBlueprints.subscribe({
      update: pinned => {
        let before = new Set(this.storage.pinnedBlueprints.get());
        let after = new Set(pinned);
        for (let id of new Set([...before, ...after])) {
          let record = before.has(id) === after.has(id) ? undefined : this.storage.blueprints.get(id);
          if (record) this.#ownBlueprintChanged(id, this.blueprintSummary(record, after));
        }
      },
    });
    // A workspace renamed, listed again or deleted changes the `source` of what it published.
    let workspaceChanged = (listing: GadgetRecord, gone = false) => {
      if (!this.#ownBlueprintSubscribers.size) return;
      let pinned = new Set(this.storage.pinnedBlueprints.get());
      for (let record of this.storage.blueprints.list()) {
        if (record.gadgetId !== listing.id) continue;
        let source: BlueprintSource = gone ? {type: "deletedWorkspace"}
          : {type: "workspace", workspaceId: listing.id, workspaceTitle: listing.title,
            ...(record.workpieceId !== undefined ? {gadgetId: record.workpieceId} : {})};
        this.#ownBlueprintChanged(record.id, this.blueprintSummary(record, pinned, source));
      }
    };
    this.storage.gadgets.subscribe({
      add: listing => workspaceChanged(listing),
      update: (old, listing) => { if (old.title !== listing.title) workspaceChanged(listing); },
      remove: listing => workspaceChanged(listing, true),
    });
  }

  #ownBlueprintChanged(blueprintId: string, blueprint: BlueprintUserSummary | null): void {
    this.#ownBlueprintSubscribers.send(listener => listener.updated(blueprintId, blueprint));
  }

  async subscribeToOwnBlueprints(subscriber: RpcStub<OwnBlueprintsSubscriber>): Promise<RpcStub<{}>> {
    return this.#ownBlueprintSubscribers.add(subscriber, listener => listener.snapshot(this.#listBlueprints()));
  }

  async listLibraryBlueprints(): Promise<BlueprintLibrarySummary[]> {
    let result: BlueprintLibrarySummary[] = [];
    let pinnedBlueprintIds = new Set(this.storage.pinnedBlueprints.get());
    for (let record of this.storage.libraryBlueprints.list()) {
      result.push({
        id: record.id,
        metadata: record.metadata,
        addedAt: record.addedAt,
        uploaded: record.uploaded,
        pinned: pinnedBlueprintIds.has(record.id) || undefined,
      });
    }
    result.sort((a, b) => b.addedAt.valueOf() - a.addedAt.valueOf());
    return result;
  }

  async listGatekeeperVendors(filter: GatekeeperVendorFilter = {})
      : Promise<GatekeeperVendorInfo[]> {
    let options = {
      userId: this.storage.profile.get().id
    };

    // Admin-disabled resources/gatekeepers are filtered out here, which also covers the agent (the
    // Overseer's connectable-vendor/resource list is sourced from this method).
    let config = await readAdminConfig(this.env);
    let disabledGatekeeperSet = new Set(config.disabledGatekeepers);

    let promises: Promise<GatekeeperVendorInfo | null>[] = [];

    let ids = filter.vendorIds !== undefined
        ? new Set(filter.vendorIds)
        : this.vendors.keys();
    for (let id of ids) {
      let vendor = this.vendors.get(id);
      if (!vendor || disabledGatekeeperSet.has(id)) continue;
      promises.push((async () => {
        if (filter && !(await checkGatekeeperVendorFilter(vendor, id, filter))) {
          return null;
        }

        try {
          let [description, supportedResources] = await Promise.all([
            vendor.describe(),
            vendor.getSupportedResources(options),
          ]);
          let enabledResources =
              filterEnabledResources(config, id, supportedResources)
                  .filter(resource => resource.connectable !== false || resource.creatable);
          if (enabledResources.length === 0) {
            // No admin-enabled resource offers connection or creation — hide the vendor.
            return null;
          }

          return {id, description, supportedResources: enabledResources};
        } catch (err) {
          logger.warn("failed to load gatekeeper vendor", {
            event: "gatekeeper.vendor.load.failed", vendorId: id, error: err,
          });
          return unavailableGatekeeperVendorInfo(id);
        }
      })());
    }

    return (await Promise.all(promises)).filter(value => value !== null);
  }

  async connectAccount(vendorId: string, resourceTypeIds?: string[]): Promise<ConnectFlowStart> {
    let vendor = this.vendors.get(vendorId);
    if (!vendor) {
      throw new Error("No such service: " + vendorId);
    }
    if ((await readAdminConfig(this.env)).disabledGatekeepers.includes(vendorId.toLowerCase())) {
      throw new Error(`The "${vendorId}" gatekeeper is disabled on this deployment.`);
    }

    let accountId = this.storage.nextAccountId.get();
    this.storage.nextAccountId.put(accountId + 1);

    let props = {
      userId: this.ctx.id.toString(),
      accountId,
      vendorId,
    };

    let callback = this.ctx.exports.GatekeeperConnectCallbackImpl({props});

    let usesIds = resourceTypeIds !== undefined &&
      (await vendor.getSupportedResources({ userId: this.storage.profile.get().id }))
        .some(resource => resource.id !== undefined);
    let {url} = await vendor.connectAccount(callback, usesIds
        ? {resourceTypeIds} : {resourceUrlPatterns: resourceTypeIds});
    let nonce = await this.openConnectFlow(accountId);
    logger.info("account connect started", {
      event: "account.connect.started", vendorId, accountId,
    });
    return { url, nonce };
  }

  // Iterate every connected-account record, skipping any that fails to load. A record can fail to
  // deserialize when its account stub points at a gatekeeper Worker that's no longer bound in this
  // deployment (workerd throws "Stub refers to a service that doesn't exist"). Skipping it keeps one
  // stale account from breaking listing, provisioning, and opt-in for all the others — the same
  // resilience subscribeConnectedAccounts relies on (it iterates through this).
  *#connectedAccountRecords(): Generator<ConnectedAccountRecord> {
    let nextAccountId = this.storage.nextAccountId.get();
    for (let id = 0; id < nextAccountId; id++) {
      let rec: ConnectedAccountRecord | undefined;
      try {
        rec = this.storage.connectedAccounts.get(id);
      } catch (err) {
        logger.warn("skipping connected account: failed to load", {
          event: "connected.account.load.skipped", accountId: id, error: err,
        });
        continue;
      }
      if (rec) yield rec;
    }
  }

  // Whether this user already has a connected account for the given vendor.
  #hasAccountForVendor(vendorId: string): boolean {
    for (let rec of this.#connectedAccountRecords()) {
      if (rec.vendorId === vendorId) return true;
    }
    return false;
  }

  // Resolve every bound vendor that auto-provisions an account (VendorDescription.autoProvisionsAccount),
  // describing them in parallel and dropping any whose describe() fails. Shared discovery step for both
  // listing and auto-provisioning ambient gatekeepers; callers apply their own admin-mode filter.
  async #ambientVendors():
      Promise<Array<{vendorId: string, vendor: Service<GatekeeperVendor>, description: VendorDescription}>> {
    let described = await Promise.all([...this.vendors].map(async ([vendorId, vendor]) => {
      try {
        let description = await vendor.describe();
        return description.autoProvisionsAccount ? {vendorId, vendor, description} : null;
      } catch (err) {
        logger.warn("failed to describe vendor", {
          event: "vendor.describe.failed", vendorId, error: err,
        });
        return null;
      }
    }));
    return described.filter(v => v !== null);
  }

  /**
   * The ambient gatekeepers the user can opt into now: mode "optional" and not yet added. Backs the
   * Connectors "Available" section. ("enabled" ones are already provisioned; "disabled" ones aren't
   * offered.)
   */
  async listAddableGatekeepers(): Promise<GatekeeperVendorInfo[]> {
    let config = await readAdminConfig(this.env);
    return (await this.#ambientVendors())
        .filter(({vendorId}) =>
            ambientGatekeeperMode(config, vendorId) === "optional" && !this.#hasAccountForVendor(vendorId))
        // Same shape as listGatekeeperVendors; ambient gatekeepers expose no resources.
        .map(({vendorId, description}) => ({id: vendorId, description, supportedResources: []}));
  }

  // Per-vendor dedup of concurrent provisionAmbientAccount() calls — same DO-input-gate race as
  // #ensureAccountsPromise (see its comment below), e.g. a double-click on "Add". Cleared on completion.
  #provisionPromises = new Map<string, Promise<void>>();

  /**
   * Opt into an ambient gatekeeper on demand: mint its connected account for this user (no OAuth).
   * Only when the vendor's mode isn't "disabled" and the user has no account yet. Idempotent.
   */
  provisionAmbientAccount(vendorId: string): Promise<void> {
    vendorId = vendorId.toLowerCase();
    let inFlight = this.#provisionPromises.get(vendorId);
    if (inFlight) return inFlight;
    let promise = this.#provisionAmbientAccount(vendorId)
        .finally(() => { this.#provisionPromises.delete(vendorId); });
    this.#provisionPromises.set(vendorId, promise);
    return promise;
  }

  async #provisionAmbientAccount(vendorId: string): Promise<void> {
    let vendor = this.vendors.get(vendorId);
    if (!vendor) throw new Error("No such service: " + vendorId);

    if (ambientGatekeeperMode(await readAdminConfig(this.env), vendorId) === "disabled") {
      throw new Error(`The "${vendorId}" gatekeeper is disabled on this deployment.`);
    }

    let description = await vendor.describe();
    if (!description.autoProvisionsAccount) {
      throw new Error(`The "${vendorId}" gatekeeper can't be added this way.`);
    }

    if (this.#hasAccountForVendor(vendorId)) return;  // already added

    await this.#createAutoProvisionedAccount(vendorId, vendor);
  }

  // Mint a vendor's connected account with no OAuth flow and persist it as auto-provisioned. The
  // caller must have already confirmed the vendor sets autoProvisionsAccount (so createAccount is
  // present) and that the user has no account for it yet.
  async #createAutoProvisionedAccount(vendorId: string, vendor: Service<GatekeeperVendor>): Promise<void> {
    let account = await (vendor as unknown as AccountCreatorStub).createAccount();
    // Resolve the description before allocating the id, so a describe() failure doesn't burn a slot.
    let description = await account.describe();
    let accountId = this.storage.nextAccountId.get();
    this.storage.nextAccountId.put(accountId + 1);
    this.storage.connectedAccounts.put({
      id: accountId,
      account,
      description,
      vendorId,
      autoProvisioned: true,
    });
  }

  // Dedup concurrent #ensureAutoProvisionedAccounts() calls. The provisioning loop awaits cross-worker
  // RPCs (describe/createAccount), which releases the DO input gate; without this, two overlapping
  // calls (e.g. the nav listing apps while a gadget opens) could both see "not provisioned" and
  // create duplicate accounts. Cleared on completion so a later call re-checks (e.g. for a gatekeeper
  // bound after this DO started).
  #ensureAccountsPromise?: Promise<void>;

  // Ensure an auto-provisioned connected account exists for every bound vendor that requests it
  // (VendorDescription.autoProvisionsAccount) and is permitted by the provisioning policy. Idempotent
  // and best-effort: a single failing vendor never blocks the others. Creates at most one account per
  // vendor. Deduped via #ensureAccountsPromise (above); callers reach it through listProvidedAccounts.
  #ensureAutoProvisionedAccounts(): Promise<void> {
    return (this.#ensureAccountsPromise ??=
      this.#provisionMissingAccounts().finally(() => { this.#ensureAccountsPromise = undefined; }));
  }

  async #provisionMissingAccounts(): Promise<void> {
    // Which vendors already have an auto-provisioned account?
    let provisioned = new Set<string>();
    for (let rec of this.#connectedAccountRecords()) {
      if (rec.autoProvisioned) provisioned.add(rec.vendorId);
    }

    let config = await readAdminConfig(this.env);
    for (let {vendorId, vendor} of await this.#ambientVendors()) {
      if (provisioned.has(vendorId)) continue;
      // Only "enabled" (forced) vendors are auto-provisioned for everyone. "optional" vendors are
      // added on demand by the user (provisionAmbientAccount); "disabled" ones never.
      if (!shouldAutoProvisionAccount(config, vendorId)) continue;

      try {
        await this.#createAutoProvisionedAccount(vendorId, vendor);
      } catch (err) {
        logger.error("failed to auto-provision account", {
          event: "account.auto.provision.failed", vendorId, error: err,
        });
      }
    }
  }

  /**
   * Ensure the user's auto-provisioned accounts exist (idempotent; see #ensureAutoProvisionedAccounts),
   * then list those that declare an agent singleton and/or a management UI. Folding the ensure in lets
   * callers (gadget open, app nav) provision and read the accounts back in a single round trip to this
   * DO. Callers filter on `description.singleton` (ambient capsules / catalog) or
   * `description.providesUi` (management-UI listing).
   * `refreshApps` refreshes management-app metadata for auto-provisioned accounts and filters disabled
   * apps. Concurrent callers await the same pending refresh. `vendorId` scopes refresh calls for
   * direct app opens; ordinary agent reads use the saved descriptions.
   */
  async listProvidedAccounts(refreshApps = false, vendorId?: string): Promise<ProvidedAccountInfo[]> {
    await this.#ensureAutoProvisionedAccounts();
    let config = await readAdminConfig(this.env);
    if (refreshApps) {
      await Promise.all(Array.from(this.#connectedAccountRecords(), async rec => {
        if (!rec.autoProvisioned || (vendorId !== undefined && rec.vendorId !== vendorId) ||
            config.disabledGatekeepers.includes(rec.vendorId) ||
            ambientGatekeeperMode(config, rec.vendorId) === "disabled") return;
        let refresh = this.#appDiscovery.get(rec.id);
        if (!refresh) {
          refresh = (async () => {
            try {
              let description = await rec.account.describe();
              if (JSON.stringify(description.providesUi) === JSON.stringify(rec.description.providesUi)) return;
              let current = this.storage.connectedAccounts.get(rec.id);
              // A disconnect may run while describe yields. Preserve other current metadata.
              if (current) {
                this.storage.connectedAccounts.put({ ...current,
                  description: { ...current.description, providesUi: description.providesUi } });
              }
            } catch {
              // Provider error messages may contain response bodies or credentials.
              logger.warn("failed to refresh an account description for app discovery", {
                event: "account.describe.refresh.failed", vendorId: rec.vendorId, accountId: rec.id,
              });
            }
          })().finally(() => { this.#appDiscovery.delete(rec.id); });
          this.#appDiscovery.set(rec.id, refresh);
        }
        await refresh;
      }));
      // Discovery yields to admin changes; use current availability for the returned list.
      config = await readAdminConfig(this.env);
    }
    let result: ProvidedAccountInfo[] = [];
    for (let rec of this.#connectedAccountRecords()) {
      if (!rec.description.singleton && !rec.description.providesUi) continue;
      // App availability must not remove accounts from the cached singleton reconciliation list.
      if (refreshApps && config.disabledGatekeepers.includes(rec.vendorId)) continue;
      // A "disabled" ambient gatekeeper's account stays dormant: don't surface its singleton capsule
      // or management UI. (Its data is preserved, so re-enabling restores it.)
      if (rec.autoProvisioned && ambientGatekeeperMode(config, rec.vendorId) === "disabled") continue;
      result.push({ accountId: rec.id, vendorId: rec.vendorId, description: rec.description });
    }
    return result;
  }

  /**
   * Get the gatekeeper class implementing a singleton account's agent session. The overseer installs
   * this gatekeeper into the owner's gadgets (as a Facet) like any other gatekeeper, so the session
   * and catalog run gadget-side in the gatekeeper's own worker — no further round-trips through this
   * DO. The account capability stays encapsulated here; only the class reference crosses out.
   */
  async getSingletonGatekeeperClass(accountId: number)
      : Promise<DurableObjectClass<Gatekeeper<any>> | null> {
    let record = this.storage.connectedAccounts.get(accountId);
    // Present only when description.singleton is set; gate on that, then call through the derived
    // SingletonAccountStub view (see its definition for why the cast is needed).
    if (!record?.description.singleton) return null;
    return (record.account as unknown as SingletonAccountStub).getSingletonGatekeeperClass();
  }

  /**
   * Open the full-page management UI for an account that declares one. `context.isAdmin` is supplied
   * fresh by the caller so admin-gated features reflect the user's current status. Return null if
   * the app is no longer available when it is opened.
   */
  async startAccountAppUi(
      accountId: number, options: Pick<AppUiContext, "isAdmin">,
  ): Promise<GatekeeperUiFrame | null> {
    let record = await this.#uiAccountRecord(accountId);
    if (!record) return null;
    let userSelectionExchange = this.ctx.exports.GatekeeperUserSelectionExchangeImpl({
      props: { selectorUserId: this.ctx.id.toString(), appAccountId: accountId },
    });
    return (record.account as unknown as SingletonAccountStub)
        .startAppUi({ isAdmin: options.isAdmin, userSelectionExchange });
  }

  // The account record behind one of this user's gatekeeper apps, or undefined
  // if `accountId` is not a UI-providing account the deployment currently
  // offers (the same test listProvidedAccounts applies, since a "disabled"
  // ambient gatekeeper's account stays dormant).
  async #uiAccountRecord(accountId: number): Promise<ConnectedAccountRecord | undefined> {
    let config = await readAdminConfig(this.env);
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record?.description.providesUi) return undefined;
    if (config.disabledGatekeepers.includes(record.vendorId)) return undefined;
    if (record.autoProvisioned) {
      if (ambientGatekeeperMode(config, record.vendorId) === "disabled") return undefined;
    }
    return record;
  }

  /**
   * Mint a single-use ticket for a user selected on behalf of a gatekeeper app,
   * redeemable through that gatekeeper app's exchange capability (see
   * GatekeeperUserSelectionExchangeImpl). Returns null if the selected user is
   * this user or does not exist. Self-selection uses stable DO identity because
   * ctx.id.name may be absent after a cold start through idFromString().
   */
  async createGatekeeperUserSelection(
      appAccountId: number, selectedUserId: string,
  ): Promise<GatekeeperUserSelection | null> {
    let app = await this.#uiAccountRecord(appAccountId);
    if (!app) throw new Error("No such app.");
    let selectedId = this.ctx.exports.UserDurableObject.idFromName(selectedUserId);
    if (this.ctx.id.equals(selectedId)) return null;
    let selectedProfile = await this.ctx.exports.UserDurableObject.get(selectedId).whoamiIfExists();
    if (!selectedProfile) return null;
    let profile = { displayName: selectedProfile.name };
    let { secret, hash: ticketHash } = await newSecretToken();
    let expiresAt = new Date(Date.now() + GATEKEEPER_USER_SELECTION_LIFETIME_MS);
    this.storage.pendingUserSelections.put({
      ticketHash, appAccountId, vendorId: app.vendorId, selectedUserId, expiresAt,
    });
    await this.#armExpirySweep();
    return { ticket: secret.toHex(), profile };
  }

  /**
   * Redeem a ticket returned from createGatekeeperUserSelection. A ticket can
   * only be redeemed once by the gatekeeper app account that minted it. A
   * ticket minted for a different gatekeeper app account is refused without
   * being spent, so a later valid exchange can still redeem it. Returns all of
   * the selected user's eligible same-vendor accounts. The gatekeeper handles
   * zero or multiple results. A ticket represents a Workshop user, not a
   * connected account, so a 1:1 mapping with a connected account is not
   * guaranteed.
   */
  async redeemGatekeeperUserSelection(
      appAccountId: number, ticket: string,
  ): Promise<RedeemedGatekeeperUserSelection[]> {
    let ticketHash = await hashPresentedSecret(ticket);
    let record = ticketHash === undefined
        ? undefined : this.storage.pendingUserSelections.get(ticketHash);
    if (!record || record.appAccountId !== appAccountId) {
      throw new Error("This selection has expired. Please select the user again.");
    }
    this.storage.pendingUserSelections.delete(record.ticketHash);
    if (record.expiresAt.getTime() <= Date.now()) {
      throw new Error("This selection has expired. Please select the user again.");
    }
    let app = await this.#uiAccountRecord(appAccountId);
    if (!app || app.vendorId !== record.vendorId) throw new Error("No such app.");
    return this.ctx.exports.UserDurableObject.getByName(record.selectedUserId)
        .selectableGatekeeperUsers(record.vendorId);
  }

  /**
   * Make the account's grant cover the resource types `resourceTypeIds` names. Only the
   * gatekeeper knows what it was granted, so it decides: it returns the URL of a consent flow that
   * widens the grant, opened here as a connect flow, or no URL when the grant already covers them.
   */
  async ensureAccountResources(accountId: number, resourceTypeIds: string[])
      : Promise<ConnectFlowStart | null> {
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record) throw new Error("No such account.");
    let { url } = await record.account.ensureResources(resourceTypeIds);
    if (url === undefined) {
      // Nothing to grant, yet callers ask for what the account's stored description doesn't list as
      // granted, so that list is out of date. A gatekeeper that renames a resource type's
      // `urlPattern` reads the grants it recorded under the new name, but the description stored
      // here keeps the old one until it is fetched again. Fetch it now, or the UI keeps offering a
      // grant the account already has. Best-effort: null still means nothing needed granting.
      try {
        let description = await record.account.describe();
        let current = this.storage.connectedAccounts.get(accountId);
        if (current) this.storage.connectedAccounts.put({ ...current, description });
      } catch (err) {
        logger.warn("failed to refresh a stale account description", {
          event: "account.describe.refresh.failed", vendorId: record.vendorId, accountId, error: err,
        });
      }
      return null;
    }
    return { url, nonce: await this.openConnectFlow(accountId) };
  }

  async subscribeConnectedAccounts(
      subscriber: RpcStub<ConnectedAccountsSubscriber>, filter?: ConnectedAccountsFilter)
      : Promise<RpcStub<{}>> {
    if (filter?.includeForcedAutoProvisionedAccounts) await this.#ensureAutoProvisionedAccounts();

    let connectedAccounts = this.storage.connectedAccounts;
    let vendors = this.vendors;

    subscriber = subscriber.dup();  // keep stub after return

    let seenIds = new Set<number>();
    const forget = (id: number) => {
      if (seenIds.delete(id)) subscriber.remove(id);
    };
    let vendorDescriptions = new Map<string, Promise<VendorDescription>>();

    // Snapshot the admin config once for this subscription. Changes take effect when the client
    // re-subscribes (e.g. on reconnect), matching other deployment config.
    let config = await readAdminConfig(this.env);
    let disabledGatekeeperSet = new Set(config.disabledGatekeepers);

    const subscriberUserId = this.storage.profile.get().id;
    async function notifyAdd(record: ConnectedAccountRecord) {
      // Ambient (auto-provisioned) accounts only appear in the Connectors list when their vendor is
      // "optional" — i.e. the user opted in and can manage/remove it. "enabled" (forced) accounts have
      // nothing to manage, and "disabled" ones are dormant, so both are hidden.
      // Forced accounts are included when observer verification explicitly requests them.
      if (record.autoProvisioned) {
        let mode = ambientGatekeeperMode(config, record.vendorId);
        if (mode === "disabled" ||
            (mode === "enabled" && !filter?.includeForcedAutoProvisionedAccounts)) {
          return;
        }
      }
      if (disabledGatekeeperSet.has(record.vendorId)) {
        return;  // Whole gatekeeper disabled by admin.
      }
      if (filter?.expiredOnly && areCredentialsValid(record)) {
        forget(record.id);
        return;
      }
      if (filter && !(await checkGatekeeperVendorFilter(
          record.account, record.vendorId, filter))) {
        return;
      }

      let vendor = vendors.get(record.vendorId);
      if (!vendor) {
        logger.error("no such service for connected account", {
          event: "connected.account.service.missing",
          accountId: record.id, vendorId: record.vendorId,
        });
        return;
      }

      let vendorDescription: VendorDescription;
      try {
        let vendorDescriptionPromise = vendorDescriptions.get(record.vendorId);
        if (!vendorDescriptionPromise) {
          vendorDescriptionPromise = vendor.describe().catch(err => {
            vendorDescriptions.delete(record.vendorId);
            throw err;
          });
          vendorDescriptions.set(record.vendorId, vendorDescriptionPromise);
        }
        vendorDescription = await vendorDescriptionPromise;
      } catch (err) {
        logger.warn("failed to describe connected account", {
          event: "connected.account.describe.failed",
          accountId: record.id, vendorId: record.vendorId, error: err,
        });
        return;
      }

      let supportedResources: SupportedResource[] = [];
      try {
        supportedResources = await record.account.getSupportedResources();
        supportedResources =
            filterEnabledResources(config, record.vendorId, supportedResources,
              config.disabledResources[record.vendorId]?.length
                ? await vendor.getSupportedResources({ userId: subscriberUserId })
                : supportedResources);
      } catch (err) {
        supportedResources = [];
        logger.warn("failed to get supported resources for connected account", {
          event: "connected.account.supported.resources.failed",
          accountId: record.id, vendorId: record.vendorId, error: err,
        });
      }

      // Re-read the record from synchronous DO storage after the async vendor/resource lookups
      // so a recovery or deletion that occurred mid-flight isn't overwritten by stale state.
      let current = connectedAccounts.get(record.id);
      let credentialsValid = current != null && areCredentialsValid(current);
      if (current == null || (filter?.expiredOnly && credentialsValid)) {
        forget(record.id);
        return;
      }

      seenIds.add(record.id);
      subscriber.add(record.id, record.description, vendorDescription,
          supportedResources, credentialsValid, record.vendorId).catch(unsubscribe)
    }

    let dbSubscriber = {
      async add(record: ConnectedAccountRecord) {
        await notifyAdd(record);
      },
      async update(oldRecord: ConnectedAccountRecord, newRecord: ConnectedAccountRecord) {
        await notifyAdd(newRecord);
      },
      remove(record: ConnectedAccountRecord): void {
        forget(record.id);
      }
    }

    let unsubscribe = () => {
      connectedAccounts.unsubscribe(dbSubscriber);
      subscriber[Symbol.dispose]();
    };

    // #connectedAccountRecords() skips any record that fails to load, so a single stale account
    // (e.g. one whose gatekeeper Worker is no longer bound) doesn't prevent surfacing the others.
    let promises = [...this.#connectedAccountRecords()].map(record => notifyAdd(record));

    connectedAccounts.subscribe(dbSubscriber);

    await Promise.all(promises);

    subscriber.ready().catch(unsubscribe);

    return new RpcStub<{}>({
      [Symbol.dispose]() {
        unsubscribe();
        subscriber[Symbol.dispose]();
      }
    });
  }

  async disconnectAccount(accountId: number): Promise<void> {
    let account = this.storage.connectedAccounts.get(accountId);
    if (account) {
      if (account.autoProvisioned) {
        // A forced ("enabled") ambient account can't be removed by the user — the admin controls it.
        if (shouldAutoProvisionAccount(await readAdminConfig(this.env), account.vendorId)) {
          throw new Error("This account is provided automatically and can't be disconnected.");
        }
        // An opt-in ("optional") ambient account: the user added it, so let them remove it. revoke()
        // gives the gatekeeper a chance to delete its own per-user storage (e.g. the account's
        // private collections DO) — it's its cleanup hook, not just OAuth revocation. Best-effort:
        // a gatekeeper that throws (or has nothing to revoke) must not block the user's disconnect.
        try {
          await account.account.revoke();
        } catch (err) {
          logger.error("revoke() failed during disconnect", {
            event: "account.revoke.failed",
            vendorId: account.vendorId, accountId, error: err,
          });
        }
        this.storage.connectedAccounts.delete(accountId);
        logger.info("account disconnected", {
          event: "account.disconnected",
          vendorId: account.vendorId, accountId, autoProvisioned: true,
        });
        return;
      }
      await account.account.revoke();
      this.storage.connectedAccounts.delete(accountId);
      // Disconnecting the Cloudflare account also clears the AI Gateway billing state (selected
      // account + cached balance), which is meaningless without the underlying grant.
      if (account.vendorId === CLOUDFLARE_VENDOR_ID) {
        this.storage.cloudflareBilling.put(null);
      }
      logger.info("account disconnected", {
        event: "account.disconnected",
        vendorId: account.vendorId, accountId, autoProvisioned: false,
      });
    }
  }

  async reconnectAccount(accountId: number): Promise<ConnectFlowStart> {
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record) throw new Error("No such account.");
    let { url } = await record.account.reconnect();
    return { url, nonce: await this.openConnectFlow(accountId) };
  }

  async startResourceConfigurator(
      accountId: number,
      resourceTypeId: string): Promise<ResourceConfiguratorFrame> {
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record) throw new Error("No such account.");
    return record.account.startResourceConfigurator(resourceTypeId);
  }

  async startCreationConfigurator(
      accountId: number, resourceTypeId: string, purpose?: "create" | "save")
      : Promise<GatekeeperUiFrame> {
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record) throw new Error("No such account.");
    return (record.account as unknown as CreationConfiguratorStub)
        .startCreationConfigurator(resourceTypeId, purpose);
  }

  async saveFile(accountId: number, resourceTypeId: string, destination: string, name: string,
      contentType: string, file: ReadableStream<Uint8Array>): Promise<{url: string}> {
    try {
      let record = this.storage.connectedAccounts.get(accountId);
      if (!record) throw new Error("No such account.");
      let resource = findResourceType(await record.account.getSupportedResources(), resourceTypeId);
      if (!resource?.savableFrom?.includes(contentType)) {
        throw new Error("This account cannot save that kind of file as that resource type.");
      }
      await this.#assertResourceEnabled(record.vendorId, resource);
      return await (record.account as unknown as FileSaverStub)
          .saveFile(resourceTypeId, destination, name, contentType, file);
    } catch (err) {
      // A refusal leaves the file unread: tell its producer now, not at its own deadline.
      void file.cancel(err).catch(() => {});
      throw err;
    }
  }

  /**
   * Persist a connected gatekeeper account that was established during sign-in (rather than via the
   * usual logged-in connectAccount flow). Used for providers like Cloudflare where signing in also
   * links the account for AI Gateway billing: the login callback resolves this user by verified
   * email, then calls here to store the resulting grant. That grant covers billing only: sign-in
   * requests no gadget-facing resources, so any later resource access is authorized separately.
   * Returns the id of the connected account the grant now backs, so the login callback — which the
   * gatekeeper keeps for that account's lifetime — can find it again.
   */
  async linkConnectedAccountFromLogin(
      account: Fetcher<GatekeeperUser>, vendorId: string, expiresAt?: Date): Promise<number> {
    let description = await account.describe();
    let uniqueName = description.uniqueName;

    // A repeated sign-in is a re-authorization, so the *fresh* grant is the one we want. If this
    // identity is already connected for this vendor, refresh that record in place rather than letting
    // putConnectedAccount's dedup discard the new grant: keeping the stale record would leave billing
    // broken whenever the old token had expired or was rotated out by this very re-auth — the
    // opposite of what signing in again should accomplish.
    if (uniqueName) {
      let existing = this.#findConnectedAccountByIdentity(vendorId, uniqueName);
      if (existing) {
        // Drop the now-stale grant (a separate gatekeeper-side object from the fresh one), then point
        // the existing record — keeping its id, so UI references stay stable — at the fresh grant.
        try {
          await existing.account.revoke();
        } catch (err) {
          logger.error("failed to revoke stale grant; replacing anyway", {
            event: "account.stale.grant.revoke.failed",
            accountId: existing.id, vendorId, error: err,
          });
        }
        existing.account = account;
        existing.description = description;
        existing.credentialExpiresAt = expiresAt;
        existing.credentialsExpired = false;
        this.storage.connectedAccounts.put(existing);
        return existing.id;
      }
    }

    let id = this.storage.nextAccountId.get();
    this.storage.nextAccountId.put(id + 1);
    this.storage.connectedAccounts.put({
      id,
      account,
      description,
      vendorId,
      credentialExpiresAt: expiresAt,
    });
    return id;
  }

  // Find an existing connected account for the given vendor + identity (uniqueName), excluding
  // `excludeId`. Skips records that fail to load, for the same reasons as subscribeConnectedAccounts():
  // a single corrupt record (e.g. one referencing a Worker binding that no longer exists) must not
  // poison the scan and prevent the user from connecting any new account.
  #findConnectedAccountByIdentity(vendorId: string, uniqueName: string, excludeId?: number)
      : ConnectedAccountRecord | undefined {
    let nextAccountId = this.storage.nextAccountId.get();
    for (let id = 0; id < nextAccountId; id++) {
      if (id === excludeId) continue;
      let existing: ConnectedAccountRecord | undefined;
      try {
        existing = this.storage.connectedAccounts.get(id);
      } catch (err) {
        logger.warn("skipping connected account during identity lookup: failed to load", {
          event: "connected.account.identity.lookup.skipped", accountId: id, error: err,
        });
        continue;
      }
      if (!existing) continue;
      if (existing.vendorId === vendorId && existing.description.uniqueName === uniqueName) {
        return existing;
      }
    }
    return undefined;
  }

  async putConnectedAccount(record: ConnectedAccountRecord) {
    let uniqueName = record.description.uniqueName;
    if (uniqueName &&
        this.#findConnectedAccountByIdentity(record.vendorId, uniqueName, record.id)) {
      // OAuth providers often return the currently logged-in identity when the user tries to add
      // another account. Avoid showing duplicate account rows: keep the existing record stable for
      // any UI references, and revoke the newly-created duplicate grant.
      await record.account.revoke();
      return;
    }

    this.storage.connectedAccounts.put(record);
  }

  async markCredentialsExpired(accountId: number) {
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record) throw new Error("No such account.");

    if (!record.credentialsExpired) {
      record.credentialsExpired = true;
      this.storage.connectedAccounts.put(record);
    }
  }

  async markCredentialsRestored(accountId: number, expiresAt?: Date) {
    let record = this.storage.connectedAccounts.get(accountId);
    if (!record) throw new Error("No such account.");

    record.credentialsExpired = false;
    record.credentialExpiresAt = expiresAt;
    this.storage.connectedAccounts.put(record);

    // Re-fetch the description since the user may have re-authed with different info. Best-effort:
    // the credentials are live either way, and a record still showing as expired over a failed
    // describe() would send the user back through a reconnect that changes nothing.
    try {
      const description = await record.account.describe();
      // Preserve any expiry or disconnect that happened while fetching metadata.
      const current = this.storage.connectedAccounts.get(accountId);
      if (current == null) return;
      current.description = description;
      this.storage.connectedAccounts.put(current);
    } catch (err) {
      logger.warn("failed to refresh the description of a restored account", {
        event: "account.describe.refresh.failed", vendorId: record.vendorId, accountId, error: err,
      });
    }
  }

  // --- Connect handoff (see connect-handoff.ts) ---

  /**
   * Start a connect / reconnect / ensure-resources flow for `accountId`: mints the nonce the Workshop
   * tab gives the popup (see ConnectFlowStart) and keeps its hash, so completeConnectHandoff can
   * check that the ticket the flow produces came back through that popup.
   */
  async openConnectFlow(accountId: number): Promise<string> {
    let { secret, hash: nonceHash } = await newSecretToken();
    let expiresAt = new Date(Date.now() + CONNECT_FLOW_LIFETIME_MS);
    this.storage.pendingConnectFlows.put({ nonceHash, accountId, expiresAt });
    await this.#armExpirySweep();
    return secret.toHex();
  }

  // Store a finished-but-unconfirmed flow and hand back the ticket its page must present, together
  // with the flow's nonce, over the initiating user's session. Only the ticket's hash is kept, and
  // only in this user's DO, so the ticket is redeemable by nobody else (completeConnectHandoff looks
  // it up in the caller's own DO).
  async #stagePendingHandoff(
      record: Omit<PendingHandoffRecord, "ticketHash" | "expiresAt">): Promise<ConnectHandoff> {
    let targetOrigin = handoffTargetOrigin(this.env);
    let { secret, hash: ticketHash } = await newSecretToken();
    let expiresAt = new Date(Date.now() + PENDING_HANDOFF_LIFETIME_MS);
    this.storage.pendingHandoffs.put({ ...record, ticketHash, expiresAt });
    await this.#armExpirySweep();
    return { targetOrigin, ticket: secret.toHex() };
  }

  /** A gatekeeper finished a connect flow for a reserved account id; stage it until confirmed. */
  async stagePendingConnect(accountId: number, account: Fetcher<GatekeeperUser>, vendorId: string,
                            credentialExpiresAt?: Date): Promise<ConnectHandoff> {
    let description = await account.describe();
    return this.#stagePendingHandoff({
      kind: "connect", accountId, credentialExpiresAt, connect: { account, description, vendorId },
    });
  }

  /**
   * A gatekeeper finished a reconnect/ensureResources flow; its credentials stay staged there under
   * `stageId`, which commitReconnect() names so the ticket activates exactly those credentials.
   */
  stagePendingRestore(accountId: number, stageId: string, credentialExpiresAt?: Date)
      : Promise<ConnectHandoff> {
    return this.#stagePendingHandoff({ kind: "restore", accountId, stageId, credentialExpiresAt });
  }

  /**
   * Redeem a finished flow's handoff. Called by the Workshop's own /connect/handoff page in the popup
   * over the popup's session; `nonce` proves the popup is the one this user's tab opened for that
   * flow. The ticket's record is deleted before anything else, so a ticket is single-use however the
   * rest goes (DO input gates serialize the read and delete) and a wrong nonce still spends it; the
   * nonce's flow is deleted too, so a nonce cannot be retried against another ticket. A staged
   * connect the redemption cannot activate is dropped like an unredeemed one, so no grant is left
   * reachable in a gatekeeper with nothing to revoke it.
   */
  async completeConnectHandoff(ticket: string, nonce: string): Promise<void> {
    let [ticketHash, nonceHash] =
        await Promise.all([hashPresentedSecret(ticket), hashPresentedSecret(nonce)]);
    let record: PendingHandoffRecord | undefined;
    if (ticketHash !== undefined) {
      record = this.storage.pendingHandoffs.get(ticketHash);
      if (record) this.storage.pendingHandoffs.delete(ticketHash);
    }
    let flow: PendingConnectFlow | undefined;
    if (nonceHash !== undefined) {
      flow = this.storage.pendingConnectFlows.get(nonceHash);
      if (flow) this.storage.pendingConnectFlows.delete(nonceHash);
    }
    let now = Date.now();
    if (!record || record.expiresAt.getTime() <= now ||
        !flow || flow.expiresAt.getTime() <= now || flow.accountId !== record.accountId) {
      if (record) await this.#dropPendingConnect(record);
      throw new Error("This connection attempt has expired. Please try again.");
    }

    if (record.kind === "connect") {
      if (!record.connect) throw new Error("Corrupt pending connection.");
      try {
        await this.putConnectedAccount({
          id: record.accountId, ...record.connect, credentialExpiresAt: record.credentialExpiresAt,
        });
      } catch (err) {
        await this.#dropPendingConnect(record);
        throw err;
      }
      logger.info("account connected", {
        event: "account.connect.completed", vendorId: record.connect.vendorId,
        accountId: record.accountId,
      });
    } else {
      let account = this.storage.connectedAccounts.get(record.accountId);
      if (!account) throw new Error("No such account.");
      if (record.stageId === undefined) throw new Error("Corrupt pending reconnect.");
      // A failed commit changed nothing live, and the gatekeeper's stage expires on its own.
      await account.account.commitReconnect(record.stageId);
      await this.markCredentialsRestored(record.accountId, record.credentialExpiresAt);
      logger.info("account credentials restored", {
        event: "account.reconnect.completed", vendorId: account.vendorId,
        accountId: record.accountId,
      });
    }
  }

  // Drop a pending handoff that will never activate. A staged connect holds a victim's (or just an
  // abandoned) grant in a reachable gatekeeper DO, so it is revoked, best-effort. A staged restore
  // left nothing live: the gatekeeper's staged credentials stop being committable on their own
  // (commitStagedCredentials refuses an expired stage), though they stay stored until the next
  // reconnect overwrites them; deleting them from here is a follow-up.
  async #dropPendingConnect(pending: PendingHandoffRecord): Promise<void> {
    if (pending.kind === "connect" && pending.connect) {
      try {
        await pending.connect.account.revoke();
      } catch (err) {
        logger.warn("failed to revoke unconfirmed connection", {
          event: "connect.handoff.revoke.failed", vendorId: pending.connect.vendorId,
          accountId: pending.accountId, error: err,
        });
      }
    }
    logger.info("unconfirmed connection dropped", {
      event: "connect.handoff.expired", handoffKind: pending.kind, accountId: pending.accountId,
    });
  }

  #dropPendingDeviceHandoff(pending: PendingDeviceHandoffRecord): void {
    this.storage.pendingDeviceHandoffs.delete(pending.stateHash);
    if (pending.sessionTokenId) this.storage.sessions.delete(pending.sessionTokenId);
  }

  // Arm the alarm for the soonest pending expiry, including device sessions and picker selections.
  async #armExpirySweep(): Promise<void> {
    let scheduled = await this.ctx.storage.getAlarm();
    let next: number | undefined;
    let consider = (at: number) => { if (next === undefined || at < next) next = at; };
    if (this.#notificationChats.size) {
      // Other activity must not postpone an outstanding retry; a fired alarm can schedule anew.
      consider(Math.min(scheduled ?? Infinity, Date.now() + 30_000));
    }
    let badgeRetry = this.storage.notificationBadge.get().retryAt;
    if (badgeRetry !== undefined) consider(badgeRetry);
    for (let flow of this.storage.pendingConnectFlows.list()) consider(flow.expiresAt.getTime());
    for (let pending of this.storage.pendingDeviceHandoffs.list()) {
      consider(pending.expiresAt.getTime());
    }
    for (let session of this.storage.sessions.list()) {
      if (session.expiresAt) consider(session.expiresAt.getTime());
    }
    for (let selection of this.storage.pendingUserSelections.list()) {
      consider(selection.expiresAt.getTime());
    }
    try {
      for (let pending of this.storage.pendingHandoffs.list()) consider(pending.expiresAt.getTime());
    } catch (err) {
      // A record whose stub no longer deserializes (its Worker was unbound) fails the listing, and
      // without a keys-only listing it cannot be deleted either. Staging a new connect must not
      // depend on listing old ones, so arm a retry instead: one warning per lifetime for this user
      // until the Worker is bound again, while the grant the record holds is reachable by nobody.
      logger.warn("failed to list pending handoffs", {
        event: "connect.handoff.arm.failed", error: err,
      });
      consider(Date.now() + PENDING_HANDOFF_LIFETIME_MS);
    }
    if (next === undefined) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(Math.max(1, next));
    }
  }

  /**
   * Drop unconfirmed connect handoffs, abandoned connect flows and picker selections, and expired
   * device handoffs and sessions. Device handoff cleanup also deletes its unactivated session.
   */
  async alarm(): Promise<void> {
    // A stalled workspace/push service must not prevent unrelated auth expiry cleanup.
    let deliveries = Promise.allSettled([this.#deliverNotifications(), this.#flushBadge()]);
    let now = Date.now();
    let expiredFlows = Array.from(this.storage.pendingConnectFlows.list())
        .filter(flow => flow.expiresAt.getTime() <= now);
    for (let flow of expiredFlows) this.storage.pendingConnectFlows.delete(flow.nonceHash);
    let expiredSelections = Array.from(this.storage.pendingUserSelections.list())
        .filter(selection => selection.expiresAt.getTime() <= now);
    for (let selection of expiredSelections) {
      this.storage.pendingUserSelections.delete(selection.ticketHash);
    }
    let expired: PendingHandoffRecord[] = [];
    try {
      for (let pending of this.storage.pendingHandoffs.list()) {
        if (pending.expiresAt.getTime() <= now) expired.push(pending);
      }
    } catch (err) {
      // Same failure mode as #connectedAccountRecords: a stub for a Worker that is no longer bound
      // fails to deserialize. Leave the sweep for next time (#armExpirySweep bounds the retry).
      logger.warn("failed to list pending handoffs", {
        event: "connect.handoff.sweep.failed", error: err,
      });
    }
    for (let pending of expired) {
      this.storage.pendingHandoffs.delete(pending.ticketHash);
      await this.#dropPendingConnect(pending);
    }
    for (let pending of Array.from(this.storage.pendingDeviceHandoffs.list())) {
      if (pending.expiresAt.getTime() <= now) this.#dropPendingDeviceHandoff(pending);
    }
    for (let session of Array.from(this.storage.sessions.list())) {
      if ((session.expiresAt?.getTime() ?? Infinity) <= now) {
        this.storage.sessions.delete(session.tokenId);
      }
    }
    await this.#armExpirySweep();
    for (let result of await deliveries) if (result.status === "rejected") {
      // The durable outbox already has a retry alarm; don't also trigger platform alarm retries.
      logger.warn("notification delivery deferred", {event: "notification.delivery.deferred", error: result.reason});
    }
  }

  async getGatekeeperClassFor(accountId: number, url: string)
      : Promise<{class: DurableObjectClass<Gatekeeper<any>>, vendorId: string,
                  typeUrlPattern: string, resourceTypeId?: string}> {
    let account = this.storage.connectedAccounts.get(accountId);
    if (!account) throw new Error("No such account.");
    let {class: cls, resource} = await account.account.getGatekeeperClassFor(url);
    await this.#assertResourceEnabled(account.vendorId, resource);
    return {class: cls, vendorId: account.vendorId, typeUrlPattern: resource.urlPattern,
      resourceTypeId: resource.id};
  }

  /**
   * Advisory pre-connect access description for a candidate resource URL on one of this user's
   * connected accounts. Enforces deployment admin resource policy before probing the provider,
   * and falls back to static resource metadata when the vendor does not implement
   * `describeResourceAccess`.
   */
  async describeResourceAccessFor(accountId: number, url: string, opts?: { skipLiveAccess?: boolean })
      : Promise<{ resource?: SupportedResource; access?: AccessDescription }> {
    let account = this.storage.connectedAccounts.get(accountId);
    if (!account) throw new Error("No such account.");
    let resources = await account.account.getSupportedResources();
    let resolved = resolveRequestedResource(resources, url);
    if (!resolved.ok) return {};
    let resource = resolved.resource;
    await this.#assertResourceEnabled(account.vendorId, resource);
    if (opts?.skipLiveAccess || resource.ownerOnly || !resource.hasAccessDescription) {
      return { resource };
    }
    let acct = account.account as unknown as
        Fetcher<GatekeeperUser & Required<Pick<GatekeeperUser, "describeResourceAccess">>>;
    try {
      let access = await acct.describeResourceAccess(url);
      return access ? { resource, access } : { resource };
    } catch (error) {
      // A vendor may advertise `hasAccessDescription` for `Gatekeeper.describeAccess()` without
      // implementing `GatekeeperUser.describeResourceAccess()`; fall back to static metadata.
      if (isMissingMethod(error, "describeResourceAccess")) {
        return { resource };
      }
      throw error;
    }
  }

  /**
   * Mint a gatekeeper class simulating a new resource of a creatable type (see
   * GatekeeperVendor.createResource()). It belongs to no account; the returned `action` is the
   * creation to queue. A suggested `configuration` must be a URL, for a type that describes one
   * (see SupportedResource.creationConfigurationDescription).
   */
  async createResourceGatekeeper(
      vendorId: string, resourceTypeId: string | undefined, title: string,
      legacyUrlPattern?: string, configuration?: string)
      : Promise<{class: DurableObjectClass<Gatekeeper<any>>, typeUrlPattern: string,
                  resourceTypeId?: string, action: ActionDescription}> {
    let vendor = this.vendors.get(vendorId);
    if (!vendor) throw new Error(`Unknown vendor "${vendorId}".`);
    let advertised = findResourceType(
        await vendor.getSupportedResources({ userId: this.storage.profile.get().id }),
        resourceTypeId, legacyUrlPattern);
    if (!advertised?.creatable) {
      throw new Error(`This vendor does not advertise creation of "${resourceTypeId ?? legacyUrlPattern}". ` +
          "Call listConnectableResources to see the available creations.");
    }
    let takes = advertised.creationConfigurator && advertised.creationConfigurationDescription;
    if (configuration !== undefined && !takes) {
      throw new Error(`A new ${advertised.title} takes no configuration. Leave configuration out.`);
    }
    if (configuration !== undefined && !URL.canParse(configuration)) {
      throw new Error(`configuration must be ${takes}.`);
    }
    await this.#assertResourceEnabled(vendorId, advertised);
    let {class: cls, resource, action} = await (vendor as unknown as ResourceCreatorStub)
        .createResource(getResourceTypeId(advertised), title);
    if (getResourceTypeId(resource) !== getResourceTypeId(advertised)) {
      throw new Error("Created resource type does not match the requested type.");
    }
    return {class: cls, typeUrlPattern: resource.urlPattern,
      resourceTypeId: resource.id, action};
  }

  // Block whole gatekeepers + disabled resources at the core-side chokepoints where a gatekeeper
  // class is minted (reached only via the user/UI-facing Overseer.newGatekeeper, blueprint
  // instantiation, and the agent's createExternalResource -- never from gadget code). An ambient
  // gatekeeper an admin set to "disabled" is blocked here too. Blocking here prevents minting a
  // capability to a disabled resource even if the request bypasses the (separately filtered)
  // picker/agent listings.
  async #assertResourceEnabled(vendorId: string, resource: SupportedResource) {
    let config = await readAdminConfig(this.env);
    let normalized = vendorId.toLowerCase();
    if (config.disabledGatekeepers.includes(normalized) ||
        ambientGatekeeperMode(config, normalized) === "disabled") {
      throw new Error(
          `The "${vendorId}" gatekeeper is disabled on this deployment by an administrator.`);
    }
    // Only legacy restrictions need the vendor catalog to distinguish a removed pattern from a
    // type narrowed out of this account's list. ID-only policy checks need no additional RPC.
    let advertised = config.disabledResources[normalized]?.length
      ? await this.vendors.get(normalized)!.getSupportedResources({ userId: this.storage.profile.get().id })
      : [resource];
    if (isResourceDisabled(config, normalized, resource, advertised)) {
      throw new Error(
          `The "${resource.title}" resource is disabled on this deployment by an administrator.`);
    }
  }

  /**
   * Mint a verifier from one of THIS user's connected accounts, identified by accountId. The
   * overseer passes the returned verifier to a gatekeeper's `addObserver()` or
   * `verifyObserverAccess()` so the gatekeeper can check whether this user is allowed to observe
   * the data read through it, or to a gatekeeper's `applyCreation()` to create the resource in
   * this account. Returns null if the account no longer exists (or never existed). Throws if the
   * account belongs to a different vendor (not a legitimate UI state — only reachable by bypassing
   * client-side filtering).
   *
   * Account *selection* (which of the user's accounts to use for a given binding) is done by the
   * frontend; this method validates and resolves a chosen account to its verifier.
   */
  async getVerifier(accountId: number, expectedVendorId: string)
      : Promise<Fetcher<GatekeeperUserVerifier> | null> {
    let account = this.storage.connectedAccounts.get(accountId);
    if (!account) return null;
    if (account.vendorId !== expectedVendorId) {
      // Details stay server-side: this error reaches the browser via ensureObserver → open.
      console.error(
          `getVerifier: account ${accountId} vendor "${account.vendorId}" ` +
          `!= expected "${expectedVendorId}"`);
      throw new Error("Invalid account selection for this service.");
    }
    return await account.account.getVerifier();
  }

  // All currently eligible accounts this selected user has with the requested vendor. The
  // gatekeeper, not the Workshop, decides what zero or multiple accounts mean for its operation.
  async #eligibleGatekeeperAccounts(vendorId: string): Promise<ConnectedAccountRecord[]> {
    if (!this.storage.created.get()) return [];
    vendorId = vendorId.toLowerCase();

    let config = await readAdminConfig(this.env);
    if (config.disabledGatekeepers.includes(vendorId)) return [];

    await this.#ensureAutoProvisionedAccounts();

    return [...this.#connectedAccountRecords()].filter((record) =>
      record.vendorId === vendorId && areCredentialsValid(record) &&
      (!record.autoProvisioned || ambientGatekeeperMode(config, vendorId) !== "disabled")
    );
  }

  /**
   * Return every currently eligible account belonging to this selected user and
   * vendor, each with its own identity capability and the user's fresh
   * display-name snapshot. Returns an empty array when none qualify; does not
   * choose between multiple accounts. Accounts are resolved at redemption time
   * and need not be the same accounts the user had when the ticket was minted.
   */
  async selectableGatekeeperUsers(vendorId: string): Promise<RedeemedGatekeeperUserSelection[]> {
    let accounts = await this.#eligibleGatekeeperAccounts(vendorId);
    if (accounts.length === 0) return [];
    let profile = { displayName: this.storage.profile.get().name };
    return Promise.all(accounts.map(async account => ({
      verifier: await account.account.getVerifier(), profile,
    })));
  }

  /**
   * Describe one of the user's connected accounts so a caller can name it in a message. Returns null
   * if it no longer exists.
   */
  async describeConnectedAccount(accountId: number): Promise<AccountDescription | null> {
    let account = this.storage.connectedAccounts.get(accountId);
    return account ? account.description : null;
  }

}

type GatekeeperConnectCallbackProps = {
  userId: string;
  accountId: number;
  vendorId: string;
}

export class GatekeeperConnectCallbackImpl
    extends WorkerEntrypoint<Cloudflare.Env, GatekeeperConnectCallbackProps>
    implements GatekeeperConnectCallback {
  #getUserStub() {
    let userId = this.ctx.exports.UserDurableObject.idFromString(this.ctx.props.userId);
    return this.ctx.exports.UserDurableObject.get(userId);
  }

  complete(account: Fetcher<GatekeeperUser>, expiresAt?: Date): Promise<ConnectHandoff> {
    let {accountId, vendorId} = this.ctx.props;
    return this.#getUserStub().stagePendingConnect(accountId, account, vendorId, expiresAt);
  }

  reconnectComplete(stageId: string, expiresAt?: Date): Promise<ConnectHandoff> {
    return this.#getUserStub().stagePendingRestore(this.ctx.props.accountId, stageId, expiresAt);
  }

  async credentialsExpired(): Promise<void> {
    let userStub = this.#getUserStub();
    await userStub.markCredentialsExpired(this.ctx.props.accountId);
  }

  async credentialsRestored(expiresAt?: Date): Promise<void> {
    let userStub = this.#getUserStub();
    await userStub.markCredentialsRestored(this.ctx.props.accountId, expiresAt);
  }
}

type GatekeeperUserSelectionExchangeProps = {
  selectorUserId: string;
  appAccountId: number;
};

/**
 * The capability exposed to a gatekeeper app for redeeming user selection
 * tickets (AppUiContext.userSelectionExchange). Its props contain the selecting
 * user's ID and the one gatekeeper account startAccountAppUi was called on.
 * Every ticket is redeemed against that scope, so the capability cannot resolve
 * anything that the Workshop did not mint for it.
 */
@validateRpc()
export class GatekeeperUserSelectionExchangeImpl
    extends WorkerEntrypoint<Cloudflare.Env, GatekeeperUserSelectionExchangeProps>
    implements GatekeeperUserSelectionExchange {
  /**
   * RPC validation is skipped for the same reason every gatekeeper's
   * getVerifier() skips it: the generated return validator wraps the native
   * Fetcher in a Proxy that Workers RPC then refuses to serialize. The ticket
   * itself is checked by hashPresentedSecret before it is looked up.
   */
  @skipRpcValidation()
  redeem(ticket: string): Promise<RedeemedGatekeeperUserSelection[]> {
    let { selectorUserId, appAccountId } = this.ctx.props;
    let users = this.ctx.exports.UserDurableObject;
    return users.get(users.idFromString(selectorUserId))
        .redeemGatekeeperUserSelection(appAccountId, ticket);
  }
}

export function normalizeUsername(username: string) {
  username = username.toLowerCase();

  if (!username.match(/^[a-z][a-z0-9_]*$/)) {
    throw new Error("Invalid username. Must be alphanumeric starting with a letter.")
  }

  return username;
}
