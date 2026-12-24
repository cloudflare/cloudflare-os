import { WorkerEntrypoint, DurableObject, RpcTarget, RpcStub } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import { GatekeeperUser, GatekeeperUserVerifier, GatekeeperVendor as GatekeeperVendorIface, Gatekeeper, ResourceDescription, ApprovalQueue, VendorDescription, GatekeeperConnectCallback, GatekeeperConnectOptions, AccountDescription, SupportedResource, ResourceConfiguratorFrame, workerVersionTag, type ActionDescription, type ConnectHandoff, type AccessDescription, resourceTypeUrlPattern, requestedResourceUrlPatterns, getGrantedResourceTypeIds } from '@gadgets/workshop-shared/gatekeeper';
import { describeParsedResourceAccess } from "./preflight";
import { CONNECT_TIMEOUT_MS, generateNonce, NONCE_BYTES } from "@gadgets/gatekeeper-kit/connect-nonce";
import {
  connectHandoffPageHtml, errorPageHtml, htmlResponse, INVALID_LINK_HTML,
} from "@gadgets/gatekeeper-kit/connect-pages";
import { KvTtlCache } from "@gadgets/gatekeeper-kit/cache";
import { SingleFlight } from "@gadgets/gatekeeper-kit/single-flight";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import { commitStagedCredentials, stageCredentials } from "@gadgets/gatekeeper-kit/credential-stage";
import { handleOAuthCallback, PreviewOAuth } from "@gadgets/gatekeeper-kit/preview-oauth";
import { mapLimit } from "@gadgets/gatekeeper-kit/observers";
import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import { exchangeAuthCode, getAccessToken, getGoogleAccountDescription, getGoogleAccountProfile, getGoogleVerifiedEmail, GoogleAccessToken, GoogleUserInfoError, RefreshFailure, revokeGoogleToken } from "./google-api";
import { GoogleDocsApi } from "./docs-api";
import { GoogleSheetsApi } from "./sheets-api";
import { GoogleSlidesApi } from "./slides-api";
import { GoogleApiError } from "./google-response";
import { creationAction, newFileTitle, type SimulatedFileProps } from "./creation";
import { getGoogleSlidesTypesCode, type GoogleSlidesGatekeeperImplProps } from "./slides";
import { getGoogleSheetsTypesCode, type GoogleSheetsGatekeeperImplProps } from "./sheets";
import { DriveApi, MAX_BATCH_FILES } from "./drive-api";
import { driveAccessCap, WRITE_CONNECTION_REFUSED } from "./drive-writes";
import type { DriveObservation, DriveObserverVerdicts } from "./drive-observers";
import {
  DOCS_SUBRESOURCE_NAMESPACE, DRIVE_SUBRESOURCE_NAMESPACE, parseFileSubresource,
  SHEETS_SUBRESOURCE_NAMESPACE, SLIDES_SUBRESOURCE_NAMESPACE, type DriveUnit, type FileSubresource,
  type NativeFileSubresource,
} from "./file-subresources";
import type { DriveBindingScope } from "./drive-session";
import { ChatApi, ChatApiError } from "./chat-api";
import { verifyGoogleSubresourceAccess, type GoogleVerifierApi } from "./google-verifier-types";
import { CloudIdentityApi, CloudIdentityApiError } from "./cloud-identity-api";
import { BigQueryApi, BigQueryApiError, DEFAULT_MAX_BYTES_BILLED } from "./bigquery-api";
import {
  BigQueryDataset, BigQueryDryRunResult, BigQueryField, BigQueryProject,
  BigQueryQueryOptions, BigQueryQueryResult, BigQuerySession, BigQueryTable,
} from "./bigquery-types";
import {
  GoogleCalendarApi, hasCalendarPrivateAccessRole, hasCalendarReadRole, MAX_FREE_BUSY_CALENDARS,
} from "./calendar-api";
import TYPES_CODE from "./types.txt";
import CHAT_TYPES_CODE from "./chat-types.txt";
import BIGQUERY_TYPES_CODE from "./bigquery-types.txt";
import CALENDAR_TYPES_CODE from "./calendar-types.txt";
import {
  BigQueryConfiguratorUI,
  CalendarConfiguratorUI,
  ChatAccountConfiguratorUI,
  ChatSpaceConfiguratorUI,
  ChatThreadConfiguratorUI,
  GmailConfiguratorUI,
  GoogleGroupConfiguratorUI,
  DriveConfiguratorUI,
  CreationLocationConfiguratorUI,
  TasksConfiguratorUI,
} from "./google-configurators";
import BIGQUERY_CONFIGURATOR_HTML from "./generated/bigquery-configurator-ui.txt";
import CALENDAR_CONFIGURATOR_HTML from "./generated/calendar-configurator-ui.txt";
import CHAT_ACCOUNT_CONFIGURATOR_HTML from "./generated/chat-account-configurator-ui.txt";
import CHAT_SPACE_CONFIGURATOR_HTML from "./generated/chat-space-configurator-ui.txt";
import CHAT_THREAD_CONFIGURATOR_HTML from "./generated/chat-thread-configurator-ui.txt";
import GMAIL_CONFIGURATOR_HTML from "./generated/gmail-configurator-ui.txt";
import GOOGLE_GROUP_CONFIGURATOR_HTML from "./generated/google-group-configurator-ui.txt";
import DRIVE_CONFIGURATOR_HTML from "./generated/drive-configurator-ui.txt";
import CREATION_LOCATION_CONFIGURATOR_HTML from "./generated/creation-location-configurator-ui.txt";
import TASKS_CONFIGURATOR_HTML from "./generated/tasks-configurator-ui.txt";
import GOOGLE_LOGO_SVG from "./google-logo.svg";
import { obsContext } from "./observability.js";
import { AccessTokenCache, accountTokens, AccessTokenRequest, ACCESS_TOKEN_EXPIRY_SAFETY_MS, userAccount, type AccessTokenProvider } from "./auth-retry";
import { getGoogleDocTypesCode, type GoogleDocGatekeeperImplProps } from "./docs";
import { GoogleTasksApi, TasksApiError } from "./tasks-api";
import {
  getGoogleTasksTypesCode, GoogleTasksGatekeeperImpl, parseTasksSubresource,
  sanitizeTokenRefreshError, TASKS_SUBRESOURCE_NAMESPACE,
  type GoogleTasksGatekeeperImplProps, type TasksSubresource,
} from "./tasks";
import { saveFile } from "./save-file";
import {
  BIGQUERY_HOST, BIGQUERY_QUERY_PROJECT_PARAM, BIGQUERY_RESOURCE, GMAIL_RESOURCE,
  GOOGLE_CALENDAR_RESOURCE, GOOGLE_CHAT_RESOURCE, GOOGLE_CHAT_SPACE_RESOURCE,
  GOOGLE_CHAT_THREAD_RESOURCE, GOOGLE_DRIVE_RESOURCE, GOOGLE_GROUP_RESOURCE,
  GOOGLE_TASK_LIST_RESOURCE, GOOGLE_TASKS_RESOURCE, RESOURCE_BY_KIND, SUPPORTED_RESOURCES,
  creatableKind, DRIVE_WRITES_GRANT, grantedResourceUrlPatterns, hasDriveResourceGrant,
  isPrivateGrant, parseResourceUrl, recordedResourceUrlPatterns, type RecordedResourceGrant,
} from "./resources";

import {
  beginStoredOAuthFlow, claimStoredOAuthFlow, mergeGrantedResources, prepareOAuthFlow,
  shouldDeleteCredentialsOnAlarm, type OAuthFlowMode,
} from "./oauth-flow";
import { DEFAULT_CONCURRENCY, forgetObserver, recordedUnits } from "./observers";
import {
  getBasePath,
  getBaseUrl,
  getGoogleOAuthCallbackUri,
  type GoogleOAuthEnv,
} from "./oauth";
import { stripTypeModulePrefix } from "./type-bundle";


export { GoogleDocGatekeeperImpl } from "./docs";
export { GoogleTasksGatekeeperImpl };

import {
  CALENDAR_SUBRESOURCE_NAMESPACE, freeBusySubresourceId, parseCalendarSubresource,
  type GoogleCalendarGatekeeperImplProps,
} from "./calendar";
import {
  getDriveAgentTypesCode, getDriveReadAgentTypesCode, type GoogleDriveGatekeeperImplProps,
} from "./drive";
import {
  GMAIL_SUBRESOURCE_NAMESPACE, parseGmailSubresource, type GmailGatekeeperImplProps, type GmailSubresource,
} from "./gmail";
import {
  CHAT_SUBRESOURCE_NAMESPACE, parseChatSubresource, type ChatSubresource, type GoogleChatGatekeeperImplProps,
} from "./chat";

export { GmailGatekeeperImpl } from "./gmail";
export { GoogleChatGatekeeperImpl } from "./chat";
export { ChatHookController, ChatHookDriver } from "./chat-hooks";
export { GmailHookController, GmailHookDriver } from "./gmail-hooks";
export { GoogleCalendarGatekeeperImpl, type GoogleCalendarGatekeeperImplProps } from "./calendar";
export {
  GoogleDriveGatekeeperImpl, GoogleDriveSessionImpl, type GoogleDriveGatekeeperImplProps,
} from "./drive";
export { GoogleSheetsGatekeeperImpl } from "./sheets";
export { GoogleSlidesGatekeeperImpl } from "./slides";
import { handlePubSubPush, type PushHooksEnv } from "./pubsub-push";

// Vendor id = GATEKEEPER_<NAME> binding suffix (lowercased).
const VENDOR_ID = "google";
const logger = obsContext.createLogger({
  component: "gatekeeper.google", vendorId: VENDOR_ID,
});

// Ceilings on the OAuth round trips that run while holding the credential mutex. Each must be
// bounded: an unbounded hang keeps the mutex, and every caller waiting for a token then queues
// behind it.
const TOKEN_MINT_TIMEOUT_MS = 20 * 1000;
const AUTH_CODE_EXCHANGE_TIMEOUT_MS = 30 * 1000;
const TOKEN_REVOKE_TIMEOUT_MS = 10 * 1000;

// How long a permanent mint failure suppresses further attempts. Long enough to absorb the burst a
// revoke produces (every outstanding token 401s at once, so callers arrive within milliseconds),
// short enough that the account recovers on its own once the cause is fixed — an admin lifting a
// scope restriction leaves nothing for us to observe, so we have to re-ask Google eventually.
const MINT_FAILURE_COOLDOWN_MS = 60 * 1000;

// What a token request fails with once an account has no refresh token. Of the accounts a binding
// can name, only one the Workshop disconnected loses it: revoke() deletes all of its storage. The
// connect callback goes with the rest and the Workshop deletes its record, so there is nothing to
// mark expired or reconnect, and connecting Google again creates a new account while the binding's
// props still name this one. Replacing the binding is the only remedy.
const DISCONNECTED_ACCOUNT_MESSAGE =
    "The Google account this connection was made with has been disconnected, so the connection " +
    "no longer works. Connecting Google again does not restore it: remove this connection and " +
    "connect the resource again under the same name.";

// Declare optional environment variables here since they may be omitted from wrangler.jsonc.
type Env = Cloudflare.Env & GoogleOAuthEnv & PushHooksEnv & {
  // OAuth app credentials (wrangler secrets / .dev.vars); not in wrangler.jsonc.
  CLIENT_ID?: string;
  CLIENT_SECRET?: string;
  // `write` (the default) or `read`: the most this deployment lets a Drive connection do.
  GOOGLE_DRIVE_ACCESS?: string;
}

// =======================================================================================

const NOT_CONFIGURED_HTML = errorPageHtml(
  "Google Gatekeeper Not Configured",
  "Please see the README.md for instructions on configuring an OAuth client ID and secret so that " +
  "this Cloudflare OS instance can access Google APIs.");

const GOOGLE_LOGO_URL = `data:image/svg+xml,${encodeURIComponent(GOOGLE_LOGO_SVG)}`;

/** This deployment's OAuth callback configuration, or the refusal to send while it is unusable. */
function previewOAuthFor(env: Env): PreviewOAuth | Response {
  try {
    return new PreviewOAuth({ callbackUri: getGoogleOAuthCallbackUri(env), env });
  } catch (error) {
    return new Response(
      error instanceof Error ? error.message : "Google OAuth callback is not configured.",
      { status: 503 });
  }
}

/** The account a connect link or callback state names; null when the ID is no account's. */
function linkedAccount(ctx: ExecutionContext, id: string): DurableObjectStub<UserAccount> | null {
  try {
    return userAccount(ctx.exports, id);
  } catch {
    return null;
  }
}

/** Main HTTP entrypoint: OAuth flows and Pub/Sub pushes from Google. */
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    let url = new URL(req.url);
    let basePath = getBasePath(env);
    if (!url.pathname.startsWith(basePath + "/") && url.pathname !== basePath) {
      throw new Error(`Request path ${url.pathname} does not match BASE_URL path ${basePath}`);
    }
    let relPath = url.pathname.slice(basePath.length);
    let path = relPath.slice(1).split("/");

    if (path.length === 2 && path[0].length === 64 && path[1].length === NONCE_BYTES * 2) {
      if (!env.CLIENT_ID || !env.CLIENT_SECRET) return htmlResponse(NOT_CONFIGURED_HTML);

      let [userObjectId, initiationNonce] = path;
      let previewOAuth = previewOAuthFor(env);
      if (previewOAuth instanceof Response) return previewOAuth;
      let begun = await linkedAccount(ctx, userObjectId)
        ?.beginOAuthFlow(initiationNonce, previewOAuth.redirectUri);
      if (!begun) return htmlResponse(INVALID_LINK_HTML);

      let newUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      newUrl.searchParams.set("client_id", env.CLIENT_ID);
      newUrl.searchParams.set("redirect_uri", previewOAuth.redirectUri);
      newUrl.searchParams.set("response_type", "code");
      newUrl.searchParams.set("scope", begun.scopes.join(" "));
      newUrl.searchParams.set("access_type", "offline");
      newUrl.searchParams.set("prompt", "consent");
      // Add newly-requested scopes to any the user already granted, rather than replacing them.
      newUrl.searchParams.set("include_granted_scopes", "true");
      newUrl.searchParams.set("state", await previewOAuth.createAuthorizationState({
        userObjectId, oauthNonce: begun.oauthNonce,
      }));

      return Response.redirect(newUrl.toString(), 302);
    } else if (relPath === "/pubsub" && req.method === "POST") {
      return handlePubSubPush(req, env, ctx.exports);
    } else if (relPath === "/oauth") {
      let previewOAuth = previewOAuthFor(env);
      if (previewOAuth instanceof Response) return previewOAuth;
      return handleOAuthCallback({
        url, previewOAuth, accountFor: id => linkedAccount(ctx, id),
        onProviderError: () => htmlResponse(errorPageHtml(
          "Google authorization was not completed", "Start the connection again."), 400),
        renderResult: handoff => htmlResponse(connectHandoffPageHtml(handoff)),
      });
    } else {
      return new Response("Not Found", {status: 404});
    }
  }
}

// =======================================================================================

// Top-level API exposed to the Workshop.
@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Env> implements GatekeeperVendorIface {
  status() {
    return "Google Gatekeeper";
  }

  async describe(): Promise<VendorDescription> {
    return {
      displayName: "Google",
      url: "https://google.com",
      logo: { url: GOOGLE_LOGO_URL },
      color: "#e8f0fe",
      tagline: "Draft replies, edit docs, sheets and slides, search Drive, manage calendars and tasks, post to Chat, and analyze data",
      description:
          "Connect your Google account to give Cloudflare OS access to Gmail, Google Docs, Google " +
          "Sheets, Google Slides, Google Drive, Google Calendar, Google Tasks, Google Chat, and " +
          "BigQuery. Build agents that triage email, draft and edit documents, spreadsheets and " +
          "presentations, search Drive and read its Docs, Sheets, Slides, PDFs and other files, " +
          "find focus time, schedule meetings, organize task lists, follow and post to Chat " +
          "conversations, or run analytics queries on your data.",
      providesAuth: true,
    };
  }

  async versionTag(): Promise<string | undefined> {
    return workerVersionTag(this.env);
  }

  async connectAccount(callback: Fetcher<GatekeeperConnectCallback>,
                       options?: GatekeeperConnectOptions): Promise<{url: string}> {
    let userObjectId = this.ctx.exports.UserAccount.newUniqueId();
    let initiationNonce = generateNonce();

    let authOnly = options?.scopes === "auth";
    let requestedResources = authOnly
        ? []
        : requestedResourceUrlPatterns(options, SUPPORTED_RESOURCES) ?? SUPPORTED_RESOURCES.map(resource => resource.urlPattern);
    let mode: OAuthFlowMode = authOnly ? "auth" : "connect";
    await this.ctx.exports.UserAccount.get(userObjectId)
        .setCallback(callback, initiationNonce, requestedResources, mode);

    return {
      url: `${getBaseUrl(this.env)}/${userObjectId.toString()}/${initiationNonce}`
    };
  }

  async newUser(): Promise<Fetcher<GatekeeperUser>> {
    let userObjectId = this.ctx.exports.UserAccount.newUniqueId();
    let props: GatekeeperUserImplProps = { userObjectId: userObjectId.toString() };
    return this.ctx.exports.GatekeeperUserImpl({props});
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return SUPPORTED_RESOURCES;
  }

  async createResource(resourceUrlPattern: string, title: string): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
    action: ActionDescription;
  }> {
    resourceUrlPattern = resourceTypeUrlPattern(await this.getSupportedResources(), resourceUrlPattern);
    let kind = creatableKind(resourceUrlPattern);
    let props: SimulatedFileProps = { creation: { title: newFileTitle(title) } };
    let cls: DurableObjectClass<Gatekeeper<any>>;
    switch (kind) {
      case "doc": cls = this.ctx.exports.GoogleDocGatekeeperImpl({props}); break;
      case "sheets": cls = this.ctx.exports.GoogleSheetsGatekeeperImpl({props}); break;
      case "slides": cls = this.ctx.exports.GoogleSlidesGatekeeperImpl({props}); break;
      case "driveFolder": cls = this.ctx.exports.GoogleDriveGatekeeperImpl({props}); break;
    }
    let resource = RESOURCE_BY_KIND[kind];
    return { class: cls, resource, action: creationAction(resource, props.creation.title) };
  }

  async getTypeScriptTypes(): Promise<string> {
    return [
      stripTypeModulePrefix(TYPES_CODE), getGoogleDocTypesCode(),
      getGoogleSheetsTypesCode(), getGoogleSlidesTypesCode(), CALENDAR_TYPES_CODE,
      BIGQUERY_TYPES_CODE, getDriveReadAgentTypesCode(), getDriveAgentTypesCode(), CHAT_TYPES_CODE,
      stripTypeModulePrefix(getGoogleTasksTypesCode()),
    ].join("\n");
  }
}

/**
 * A hook driver holding some of an account's hooks, which the account tells to drop them when it
 * is disconnected: Gmail's per mailbox, Chat's per space.
 */
export type HookDriverRef = { kind: "gmail" | "chat"; name: string };

/** What an OAuth flow obtains; a reconnect's is held in escrow until commitReconnect(). */
type GrantedGoogleCredentials = {
  refreshToken: string;
  accessToken: GoogleAccessToken;
  grantedScopes: string[];
  requestedResources: string[];
};

// How long an account reuses an answer about its access to a subresource, counted from when it
// started asking Google. Google doesn't tell us when a share changes: a revoked share is noticed
// only once the answer that allowed it expires, while a denial is kept briefly so that a new share
// is noticed soon.
const SUBRESOURCE_ACCESS_ALLOWED_TTL_MS = 15 * 60_000;
const SUBRESOURCE_ACCESS_DENIED_TTL_MS = 15_000;

/** How long an answer about access to a subresource is reused, as it allowed or denied it. */
function subresourceAccessTtl(allowed: boolean): number {
  return allowed ? SUBRESOURCE_ACCESS_ALLOWED_TTL_MS : SUBRESOURCE_ACCESS_DENIED_TTL_MS;
}

// The most answers about events an account keeps (see #eventAnswers): several of the largest
// listings an observation can report.
const MAX_EVENT_ANSWERS = 10_000;

/** A subresource whose access a UserAccount checks for itself (see parseAccountSubresource). */
type AccountSubresource =
  | { kind: "calendar" | "events" | "owner"; calendarId: string }
  | { kind: "freeBusy"; calendarId: string }
  | { kind: "event"; calendarId: string; eventId: string }
  | { kind: "bigQueryDataset"; dataset: BigQueryDatasetRef }
  | GmailSubresource
  | ChatSubresource
  | TasksSubresource
  | FileSubresource;

/**
 * What a subresource a Google gatekeeper asks an account about names: a calendar or its free/busy
 * (see parseCalendarSubresource), a BigQuery dataset, a Gmail mailbox's owner or a Google Group
 * whose mail a Gmail binding shares (see parseGmailSubresource), a Google Chat
 * conversation, its member list or account (see parseChatSubresource), or a Drive file, its content
 * or a folder, or a native Docs, Sheets or Slides file (see parseFileSubresource). Throws for any
 * other ID.
 */
function parseAccountSubresource(subresource: string): AccountSubresource {
  switch (parseSubresourceId(subresource).namespace) {
    case CALENDAR_SUBRESOURCE_NAMESPACE:
      return parseCalendarSubresource(subresource);
    case BIGQUERY_SUBRESOURCE_NAMESPACE:
      return { kind: "bigQueryDataset", dataset: parseBigQueryDatasetSubresource(subresource) };
    case GMAIL_SUBRESOURCE_NAMESPACE:
      return parseGmailSubresource(subresource);
    case CHAT_SUBRESOURCE_NAMESPACE:
      return parseChatSubresource(subresource);
    case TASKS_SUBRESOURCE_NAMESPACE:
      return parseTasksSubresource(subresource);
    case DRIVE_SUBRESOURCE_NAMESPACE:
    case DOCS_SUBRESOURCE_NAMESPACE:
    case SHEETS_SUBRESOURCE_NAMESPACE:
    case SLIDES_SUBRESOURCE_NAMESPACE:
      return parseFileSubresource(subresource);
    default:
      throw new Error("Not a Google subresource.");
  }
}

/** What a caller is told when Google permanently refuses to refresh the account's access token. */
function refreshFailureMessage(failure: RefreshFailure): string {
  if (failure.reason === "policyBlocked") {
    return "A Google Workspace admin has restricted access this connection needs " +
        `(${failure.detail}). Ask your administrator to allow it — re-authenticating will not help.`;
  }
  // The account's organization limits how long a sign-in lasts for Google Cloud, which a connection
  // holding a Cloud scope such as BigQuery's is subject to. Only signing in again renews it. Google
  // names the condition with either subtype.
  if (failure.subtype === "invalid_rapt" || failure.subtype === "rapt_required") {
    return "Google needs this account to sign in again: its organization requires a new sign-in " +
        "for Google Cloud access (such as BigQuery) every so often. Please re-authenticate.";
  }
  return "Google credentials have expired or been revoked. Please re-authenticate.";
}

const TASKS_OAUTH_SCOPE = "https://www.googleapis.com/auth/tasks";
const TASKS_READONLY_OAUTH_SCOPE = "https://www.googleapis.com/auth/tasks.readonly";

function hasTasksOAuthScope(scopes: readonly string[] | undefined): boolean {
  return scopes !== undefined &&
    scopes.some(scope => scope === TASKS_OAUTH_SCOPE || scope === TASKS_READONLY_OAUTH_SCOPE);
}

export class UserAccount extends DurableObject<Env> {
  // Serialize minting, reconnect, and revoke against each other. Minting is a network round trip, so
  // without this a single invalidated token has every concurrent caller mint its own — a burst
  // against Google's token endpoint that may get rate-limited, turning a recoverable 401 into a hard
  // failure. It also keeps a mint from interleaving with credentials being replaced or wiped.
  #credentials = new SerialTaskQueue();

  // The last mint that failed permanently — revoked credentials, or a scope an admin has blocked.
  #mintFailure: { error: Error; at: number } | undefined;

  // This account's answers about its own access to subresources, keyed by subresource and
  // partitioned by the credentials that learned them (see #credentialsId), so an answer can't
  // outlive a disconnect that left storage behind, nor survive a reconnect, which may sign in as
  // another Google account. Bypassed while the account holds no credentials.
  #access = new KvTtlCache(this.ctx.storage.kv, () => this.#credentialsId(), { name: "access" });

  // This account's answers about events, each with whether readers see the event in full and when
  // what it shows was asked, for the credentials that learned them: what Google answered when asked,
  // and what a listing showed (see recordSharedEvents). Held in memory alone, the oldest dropped past
  // MAX_EVENT_ANSWERS, since every listing would otherwise store a row per event for good.
  #eventAnswers: {credentialsId: string; answers: Map<string, {shared: boolean; at: number}>} | undefined;
  // Lookups of an event under way, each keyed by the credentials asking and the event's ID, so
  // checks made together share one, and no older answer lands after a newer one.
  #eventLookups = new SingleFlight();

  // Names the credentials installed now, or undefined while there are none. Every install names
  // its credentials afresh, and revoking deletes the name with everything else, so no load that
  // started under earlier credentials can find the same name when it finishes. Credentials
  // installed before names existed are named on first use.
  #credentialsId(): string | undefined {
    let kv = this.ctx.storage.kv;
    if (!kv.get<string>("refreshToken")) return undefined;
    let id = kv.get<string>("credentialsId");
    if (id === undefined) {
      id = crypto.randomUUID();
      kv.put<string>("credentialsId", id);
    }
    return id;
  }

  async setCallback(
      callback: Fetcher<GatekeeperConnectCallback>, initiationNonce: string,
      requestedResources: string[], mode: OAuthFlowMode) {
    if (!this.ctx.storage.kv.get<string>("refreshToken")) {
      this.ctx.storage.setAlarm(Date.now() + CONNECT_TIMEOUT_MS);
    }

    this.ctx.storage.kv.put("callback", callback);
    prepareOAuthFlow(this.ctx.storage.kv, initiationNonce, requestedResources, mode, Date.now());
  }

  /** Prepare a reconnect or scope-expansion attempt for this account. */
  async prepareReconnect(initiationNonce: string, requestedResources: string[]) {
    prepareOAuthFlow(
      this.ctx.storage.kv, initiationNonce, requestedResources, "reconnect", Date.now());
  }

  /**
   * The grantable resource `urlPattern`s currently granted on this account. Used to decide
   * whether ensureResources() needs to expand.
   */
  async getGrantedResourceUrlPatterns(): Promise<string[]> {
    return grantedResourceUrlPatterns(this.#recordedGrant());
  }

  /**
   * The resource `urlPattern`s a reconnect must re-request. Unlike the granted set, this keeps a
   * resource whose scope requirements have grown since it was granted, which is the only way the
   * consent screen can ever repair it.
   */
  async getRequestableResourceUrlPatterns(): Promise<string[]> {
    return recordedResourceUrlPatterns(this.#recordedGrant());
  }

  #recordedGrant(): RecordedResourceGrant {
    let resourceUrlPatterns = this.ctx.storage.kv.get<string[]>("grantedResources");
    let oauthScopes = this.ctx.storage.kv.get<string[]>("grantedScopes");
    let resourceTypeIds = this.ctx.storage.kv.get<string[]>("grantedResourceTypeIds");
    return {
      ...(resourceTypeIds === undefined ? {} : { resourceTypeIds }),
      ...(resourceUrlPatterns === undefined ? {} : { resourceUrlPatterns }),
      ...(oauthScopes === undefined ? {} : { oauthScopes }),
    };
  }

  /** Begin the stored consent attempt, or return null when its initiation nonce is invalid. */
  async beginOAuthFlow(initiationNonce: string, oauthRedirectUri: string): Promise<{
    oauthNonce: string,
    scopes: string[],
  } | null> {
    let oauthNonce = generateNonce();
    // Where the deployment keeps Google Drive read-only, no consent asks Google for the scope
    // Drive writes need. The grant stays in the attempt, so it is asked for again once they are
    // allowed.
    let withheld = driveAccessCap(this.env) === "write" ? [] : [DRIVE_WRITES_GRANT];
    return beginStoredOAuthFlow(
        this.ctx.storage.kv, initiationNonce, oauthNonce, oauthRedirectUri, Date.now(), withheld);
  }

  consumeOAuthNonce(oauthNonce: string): boolean {
    return claimStoredOAuthFlow(this.ctx.storage.kv, oauthNonce, Date.now()) !== null;
  }
  /**
   * Finishes the OAuth code exchange and returns the handoff for the page the browser lands on, or
   * null if the OAuth nonce is invalid or expired.
   */
  async acceptAuthCode(code: string, oauthNonce: string): Promise<ConnectHandoff | null> {
    let flow = claimStoredOAuthFlow(this.ctx.storage.kv, oauthNonce, Date.now());
    if (!flow) return null;

    let { CLIENT_ID: clientId, CLIENT_SECRET: clientSecret } = this.env;
    if (!clientId || !clientSecret) {
      throw new Error("The Google Gatekeeper is not configured.");
    }

    // The credential swap is serialized against minting and revoke, but the callbacks below are
    // not: they are outbound RPCs that can re-enter this object, and awaiting one while holding the
    // mutex would deadlock. So the locked section returns what the notifications need and the
    // notifications happen after it releases.
    let completion = await this.#credentials.run(async () => {
      let callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
      if (!callback) {
        // Must have timed out.
        throw new Error("Took too long to complete the authorization. Please try again.");
      }

      let response = await exchangeAuthCode(
          code, clientId, clientSecret, flow.oauthRedirectUri,
          AbortSignal.timeout(AUTH_CODE_EXCHANGE_TIMEOUT_MS));

      if (!response.refreshToken) {
        throw new Error("OAuth exchange didn't return refresh token?");
      }

      let granted: GrantedGoogleCredentials = {
        refreshToken: response.refreshToken, accessToken: response.accessToken,
        grantedScopes: response.grantedScopes, requestedResources: flow.requestedResources,
      };
      if (flow.mode === "reconnect") {
        // The reconnect URL is a bearer capability, so the new grant is only staged until the
        // Workshop has confirmed the browser that finished the flow is the owner's (see
        // commitReconnect). Bound gadgets keep reading the current token meanwhile.
        let stageId = stageCredentials(this.ctx.storage.kv, granted, Date.now());
        return { callback, mode: flow.mode, stageId };
      }
      this.#install(granted);
      return { callback, mode: flow.mode, stageId: undefined };
    });

    let callback = completion.callback;
    let handoff: ConnectHandoff;
    if (completion.stageId !== undefined) {
      handoff = await callback.reconnectComplete(completion.stageId);
    } else {
      try {
        let props: GatekeeperUserImplProps = { userObjectId: this.ctx.id.toString() };
        handoff = await callback.complete(this.ctx.exports.GatekeeperUserImpl({props}));
      } catch (err) {
        this.ctx.storage.kv.delete("refreshToken");
        throw err;
      }

      if (completion.mode === "auth") {
        this.ctx.storage.kv.put("deleteCredentialsOnAlarm", true);
        this.ctx.storage.setAlarm(Date.now() + 2 * 60 * 1000);
      } else {
        this.ctx.storage.deleteAlarm();
      }
    }

    return handoff;
  }

  /** Makes the grant staged under `stageId` live; see GatekeeperUser.commitReconnect. */
  async commitReconnect(stageId: string): Promise<void> {
    await this.#credentials.run(async () => {
      let staged = commitStagedCredentials<GrantedGoogleCredentials>(
          this.ctx.storage.kv, Date.now(), stageId);
      if (!staged) throw new Error("No reconnect is awaiting confirmation. Please try again.");
      this.#install(staged);
    });
  }

  /** Makes a grant the account's live one, under a new credentials name; held under `#credentials`. */
  #install(granted: GrantedGoogleCredentials): void {
    let kv = this.ctx.storage.kv;
    kv.put<string>("refreshToken", granted.refreshToken);
    kv.put<GoogleAccessToken>("accessToken", granted.accessToken);
    kv.put<string>("credentialsId", crypto.randomUUID());
    // These credentials are new, so any recorded permanent failure no longer applies
    this.#mintFailure = undefined;
    kv.put<string[]>("grantedScopes", granted.grantedScopes);
    mergeGrantedResources(kv, granted.requestedResources);
  }

  /**
   * Whether this account can read each subresource, in order. An allowed answer is reused for up
   * to SUBRESOURCE_ACCESS_ALLOWED_TTL_MS and a denial for up to SUBRESOURCE_ACCESS_DENIED_TTL_MS,
   * until credentials are next installed; one about an event is kept in memory alone, so it is also
   * forgotten when this object is. Throws for an ID it can't check, or when access can't be
   * determined, which is never reused.
   */
  async checkSubresourceAccess(subresources: string[]): Promise<boolean[]> {
    // Parsed before anything is asked, so an ID this account can't check is refused outright.
    let parsed = new Map(subresources.map(subresource =>
        [subresource, parseAccountSubresource(subresource)] as const));
    // Whoever is being admitted sees what this throws, so a failed refresh of this account's
    // credentials reports Google's error code, never its prose.
    let getToken = async (opts?: AccessTokenRequest) => {
      try {
        return (await this.getAccessToken(opts)).token;
      } catch (error) {
        throw sanitizeTokenRefreshError(error);
      }
    };
    let freeBusy = new Map<string, string>();
    let calendars = new Map<string, {kind: "calendar" | "events" | "owner"; calendarId: string}>();
    let events = new Map<string, {calendarId: string; eventId: string}>();
    let datasets = new Map<string, BigQueryDatasetRef>();
    let owners = new Map<string, string>();
    let tasksOwners = new Map<string, string>();
    let groups = new Map<string, string>();
    let conversations = new Map<string, { spaceName: string; members: boolean }>();
    let driveUnits = new Map<string, DriveUnit>();
    let nativeFiles = new Map<string, NativeFileSubresource>();
    for (let [subresource, resource] of parsed) {
      if (resource.kind === "bigQueryDataset") datasets.set(subresource, resource.dataset);
      else if (resource.kind === "gmailUser" || resource.kind === "chatUser") {
        owners.set(subresource, resource.subject);
      } else if (resource.kind === "tasksUser") {
        tasksOwners.set(subresource, resource.subject);
      } else if (resource.kind === "gmailGroup") {
        groups.set(subresource, resource.groupName);
      } else if (resource.kind === "chatSpace" || resource.kind === "chatSpaceMembers") {
        conversations.set(subresource,
          { spaceName: resource.spaceName, members: resource.kind === "chatSpaceMembers" });
      } else if (
        resource.kind === "file" || resource.kind === "folder" || resource.kind === "content"
      ) {
        driveUnits.set(subresource, resource);
      } else if ("calendarId" in resource) {
        if (resource.kind === "freeBusy") freeBusy.set(subresource, resource.calendarId);
        else if (resource.kind === "event") events.set(subresource, resource);
        else calendars.set(subresource, resource);
      } else nativeFiles.set(subresource, resource);
    }
    let api = new GoogleCalendarApi(getToken);
    let ttl = subresourceAccessTtl;
    let access = new Map<string, boolean>();
    // Each Google request is cached on its own, so a later failure keeps what earlier ones learned,
    // and the free/busy queries carry only the calendars without a recent answer. One request at a
    // time, so a long list doesn't trip Google's per-user rate limit. A query Google refuses
    // outright (expired credentials, a missing scope, a rate limit) says nothing about the
    // account's access, so it throws rather than reading as a denial.
    let freeBusyIds = [...freeBusy.keys()];
    let freeBusyAnswers = await this.#access.cachedMany(freeBusyIds, ttl, missing =>
        api.hasFreeBusyAccess(missing.map(subresource => freeBusy.get(subresource)!)),
        {batchSize: MAX_FREE_BUSY_CALENDARS});
    freeBusyIds.forEach((subresource, index) => access.set(subresource, freeBusyAnswers[index]));
    for (let [subresource, {kind, calendarId}] of calendars) {
      // What Gmail added is the original account's alone, and no account can be shown to be it: a
      // primary calendar's ID is an address, which Google can give a new account once the old is
      // deleted.
      if (kind === "owner") {
        access.set(subresource, false);
        continue;
      }
      access.set(subresource, await this.#access.cached(subresource, ttl, () => api.hasCalendarRole(
          calendarId, kind === "events" ? hasCalendarReadRole : hasCalendarPrivateAccessRole)));
    }
    // Google answers for one event per request, so a few run at a time, and once one fails no more
    // start. Nor once an event isn't shared with readers: its calendar then requires private access
    // whatever the rest answer, so they would only spend the account's quota.
    let eventEntries = [...events];
    let unshared = new Set<string>();
    let eventAnswers = await mapLimit(eventEntries, DEFAULT_CONCURRENCY,
      async ([subresource, {calendarId, eventId}]) => {
        if (unshared.has(calendarId)) return false;
        let shared = this.#knownEventAnswer(subresource);
        if (shared === undefined) {
          let credentialsId = this.#credentialsId();
          shared = await this.#eventLookups.run(`${credentialsId} ${subresource}`, async () => {
            let at = Date.now();
            let answer = await api.readersSeeAsMuch(calendarId, eventId);
            // Its requests each take the current token, so a reconnect between them could pair one
            // account's 404 with another's role, which reads as the event purged.
            if (this.#credentialsId() !== credentialsId) {
              throw new Error("Google account credentials changed during observer verification.");
            }
            this.#rememberEventAnswers([subresource], answer, at, false);
            return answer;
          });
        }
        if (!shared) unshared.add(calendarId);
        return shared;
      });
    eventEntries.forEach(([subresource], index) => access.set(subresource, eventAnswers[index]));
    if (datasets.size > 0) {
      let bigQuery = new BigQueryApi(getToken);
      for (let [subresource, dataset] of datasets) {
        access.set(subresource, await this.#access.cached(subresource, ttl,
            () => hasBigQueryDatasetAccess(bigQuery, dataset)));
      }
    }
    if (conversations.size > 0) {
      let chat = new ChatApi(getToken);
      // Chat answers for one space per request, so a few run at a time.
      let entries = [...conversations];
      let answers = await mapLimit(entries, DEFAULT_CONCURRENCY,
        ([subresource, { spaceName, members }]) =>
          this.#access.cached(subresource, ttl, () => hasChatAccess(chat, spaceName, members)));
      entries.forEach(([subresource], index) => access.set(subresource, answers[index]));
    }
    if (driveUnits.size > 0) {
      // As verifyDriveObservations does, an account without a Drive grant is denied every Drive
      // unit, and Drive is asked about each unit (100 to a batch) only for one with it.
      let drive = new DriveApi(getToken);
      let unitIds = [...driveUnits.keys()];
      let answers = await this.#access.cachedMany(unitIds, ttl, async missing => {
        let units = missing.map(subresource => driveUnits.get(subresource)!);
        return hasDriveResourceGrant(await this.getGrantedResourceUrlPatterns())
          ? drive.checkObservations(units)
          : units.map(() => false);
      }, { batchSize: MAX_BATCH_FILES });
      unitIds.forEach((subresource, index) => access.set(subresource, answers[index]));
    }
    if (nativeFiles.size > 0) {
      // Docs, Sheets and Slides answer for one file per request, so a few run at a time.
      let entries = [...nativeFiles];
      let answers = await mapLimit(entries, DEFAULT_CONCURRENCY, ([subresource, file]) =>
          this.#access.cached(subresource, ttl, () => hasNativeFileAccess(getToken, file)));
      entries.forEach(([subresource], index) => access.set(subresource, answers[index]));
    }
    if (groups.size > 0) {
      for (let [subresource, groupName] of groups) {
        access.set(subresource, await this.#access.cached(subresource, ttl,
            () => hasGoogleGroupMembership(getToken, groupName)));
      }
    }
    if (owners.size > 0) {
      // A mailbox, Chat account, or Google Tasks account is private to its owner, so only that
      // same Google account can read it. Check credential generation across the profile lookup so
      // an in-flight allow overtaken by a reconnect cannot be returned for the new account.
      let ownerIds = [...owners.keys()];
      let answers = await this.#access.cachedMany(ownerIds, ttl, async missing => {
        let credBefore = this.#credentialsId();
        let { sub } = await getGoogleAccountProfile(getToken);
        if (this.#credentialsId() !== credBefore) {
          throw new Error("Google account credentials changed during observer verification.");
        }
        return missing.map(subresource => owners.get(subresource) === sub);
      });
      ownerIds.forEach((subresource, index) => access.set(subresource, answers[index]));
    }
    if (tasksOwners.size > 0) {
      // Google Tasks data is private to the connected account AND requires live Tasks read access.
      // UserInfo (to verify `sub`) and, when `sub` matches a requested owner, a lightweight
      // `tasklists.list(maxResults=1)` probe run against the same access token and credential
      // generation, so a revoked or missing Tasks scope cannot pass on UserInfo alone. Answers are
      // cached per credential generation for SUBRESOURCE_ACCESS_ALLOWED_TTL_MS when allowed and
      // SUBRESOURCE_ACCESS_DENIED_TTL_MS when denied.
      let tasksOwnerIds = [...tasksOwners.keys()];
      let answers = await this.#access.cachedMany(tasksOwnerIds, ttl, async missing => {
        let credBefore = this.#credentialsId();
        if (!credBefore || !this.ctx.storage.kv.get<string>("refreshToken")) {
          throw new Error(DISCONNECTED_ACCOUNT_MESSAGE);
        }
        let hasTasksScope = hasTasksOAuthScope(this.#recordedGrant().oauthScopes);
        if (!hasTasksScope) {
          return missing.map(() => false);
        }
        let token = await getToken();
        let probe = async () => {
          let { sub } = await getGoogleAccountProfile(async () => token);
          // Another Google account can never read these tasks, so only the owner's own needs the
          // Tasks probe: an outage there must not hold up a denial UserInfo already settles.
          if (missing.some(subresource => tasksOwners.get(subresource) === sub)) {
            await new GoogleTasksApi(async () => token).listTaskLists({ maxResults: 1 });
          }
          return sub;
        };
        let sub: string;
        try {
          try {
            sub = await probe();
          } catch (error) {
            if (!((error instanceof TasksApiError || error instanceof GoogleUserInfoError) && error.status === 401)) {
              throw error;
            }
            if (this.#credentialsId() !== credBefore) {
              throw new Error("Google account credentials changed during observer verification.", { cause: error });
            }
            token = await getToken({ forceRefresh: true, staleToken: token });
            sub = await probe();
          }
        } catch (error) {
          if (
            error instanceof TasksApiError &&
            error.status === 403 &&
            isDefiniteTasksAccessDenial(error)
          ) {
            return missing.map(() => false);
          }
          throw error;
        }
        let credAfter = this.#credentialsId();
        if (!credAfter || credAfter !== credBefore) {
          throw new Error("Google account credentials changed during observer verification.");
        }
        let stillHasTasksScope = hasTasksOAuthScope(this.#recordedGrant().oauthScopes);
        if (!stillHasTasksScope) {
          return missing.map(() => false);
        }
        return missing.map(subresource => tasksOwners.get(subresource) === sub);
      });
      tasksOwnerIds.forEach((subresource, index) => access.set(subresource, answers[index]));
    }
    return subresources.map(subresource => access.get(subresource)!);
  }

  /** Current credential generation ID, or undefined when disconnected. */
  async getCredentialsId(): Promise<string | undefined> {
    return this.#credentialsId();
  }

  /**
   * Atomically checks that this account is connected and holds at least one grant in
   * `acceptedUrlPatterns`, then returns an access token paired with the credential generation
   * (`credentialsId`) that backed it. Throws if disconnected, ungranted, or if credentials rotated
   * while minting the token.
   */
  async getGrantedCredentialSnapshot(
    acceptedUrlPatterns: string[],
    opts?: AccessTokenRequest,
  ): Promise<{ token: GoogleAccessToken; credentialsId: string }> {
    let credentialsId = this.#credentialsId();
    if (!credentialsId) throw new Error(DISCONNECTED_ACCOUNT_MESSAGE);
    let requireGrant = () => {
      let granted = grantedResourceUrlPatterns(this.#recordedGrant());
      if (!acceptedUrlPatterns.some(pattern => granted.includes(pattern))) {
        throw new Error(
          "This Google account has not granted access to the requested resource. Reconnect to grant it.");
      }
    };
    requireGrant();
    let token: GoogleAccessToken;
    try {
      token = await this.getAccessToken(opts);
    } catch (error) {
      throw sanitizeTokenRefreshError(error);
    }
    if (this.#credentialsId() !== credentialsId) {
      throw new Error("Google account credentials changed while loading token.");
    }
    requireGrant();
    return { token, credentialsId };
  }

  /**
   * Records that this account was shown each event as shared with every reader, by a listing begun
   * at `startedAt` and fetched with `token` alone, so verifying that listing can rely on it for as
   * long as an allowed answer is reused. Recorded only if `token` is still this account's current
   * one: a gatekeeper can hold a bearer from credentials since replaced, perhaps another account's.
   * Each counts from when the listing began, no later than now as the gatekeeper's clock may run
   * ahead of this one, so it never outlives what Google showed. Takes event IDs only, since any
   * other answer recorded true would admit observers it never checked.
   */
  async recordSharedEvents(subresources: string[], token: string, startedAt: number): Promise<void> {
    if (subresources.some(subresource => parseAccountSubresource(subresource).kind !== "event")) {
      throw new Error("Only Calendar event subresources can be recorded as shared.");
    }
    if (this.ctx.storage.kv.get<GoogleAccessToken>("accessToken")?.token !== token) return;
    this.#rememberEventAnswers(subresources, true, Math.min(startedAt, Date.now()), true);
  }

  /**
   * Remembers answers about events asked at `at` under the credentials installed now. One
   * `fromListing`, which shows an event shared, replaces neither a denial nor one a lookup under
   * way will give: either may be newer than what the listing showed, and no clock can tell, as a
   * lookup may answer long after it asked and the listing's start is the gatekeeper's to say. A
   * denial no longer reused is asked about again instead.
   */
  #rememberEventAnswers(subresources: string[], shared: boolean, at: number, fromListing: boolean): void {
    let credentialsId = this.#credentialsId();
    if (credentialsId === undefined) return;
    if (this.#eventAnswers?.credentialsId !== credentialsId) {
      this.#eventAnswers = {credentialsId, answers: new Map()};
    }
    let {answers} = this.#eventAnswers;
    for (let subresource of subresources) {
      let known = answers.get(subresource);
      let answer = {shared, at};
      if (fromListing && (known?.shared === false ||
          this.#eventLookups.pending(`${credentialsId} ${subresource}`))) {
        if (!known) continue;
        // Kept over the listing's, but moved like it, since verifying the listing will want it.
        answer = known;
      }
      // Moved to the end, as a Map keeps insertion order, so the oldest go first.
      answers.delete(subresource);
      answers.set(subresource, answer);
    }
    for (let subresource of answers.keys()) {
      if (answers.size <= MAX_EVENT_ANSWERS) break;
      answers.delete(subresource);
    }
  }

  /** This account's fresh answer about an event, under the credentials installed now, if it has one. */
  #knownEventAnswer(subresource: string): boolean | undefined {
    if (this.#eventAnswers?.credentialsId !== this.#credentialsId()) return undefined;
    let known = this.#eventAnswers?.answers.get(subresource);
    return known && Date.now() - known.at < subresourceAccessTtl(known.shared) ? known.shared : undefined;
  }

  /**
   * Whether the stored token still satisfies this request, i.e. can be served without minting.
   *
   * A `staleToken` request comes from a caller that just had a 401. It must not be answered from the
   * expiry check — the whole point is that Google rejected a token that had not yet expired. It is
   * satisfied only if the stored token is no longer the one that failed, which means another caller
   * already replaced it and this caller should take theirs.
   *
   * A `reloadStored` request needs no arm of its own: it asks only to bypass the caller's *own* memo,
   * and the stored token is exactly the answer it wants — which is what makes it mint nothing.
   */
  #tokenSatisfies(cached: GoogleAccessToken | undefined, opts?: AccessTokenRequest)
      : cached is GoogleAccessToken {
    if (!cached) return false;
    // Expiry gates every path — no request, however it is phrased, is answered with a token that is
    // already inside the safety window.
    if (cached.expires.valueOf() <= Date.now() + ACCESS_TOKEN_EXPIRY_SAFETY_MS) return false;
    if (opts?.staleToken !== undefined) return cached.token !== opts.staleToken;
    return !opts?.forceRefresh;
  }

  async getAccessToken(opts?: AccessTokenRequest): Promise<GoogleAccessToken> {
    let { CLIENT_ID: clientId, CLIENT_SECRET: clientSecret } = this.env;
    if (!clientId || !clientSecret) {
      throw new Error("The Google Gatekeeper is not configured.");
    }

    // Checked before the cached access token, so a disconnected account serves nothing.
    if (!this.ctx.storage.kv.get<string>("refreshToken")) {
      throw new Error(DISCONNECTED_ACCOUNT_MESSAGE);
    }

    // Fast path, deliberately outside the lock: the overwhelmingly common case is a valid cached
    // token, and that must not serialize behind anything.
    let cached = this.ctx.storage.kv.get<GoogleAccessToken>("accessToken");
    if (this.#tokenSatisfies(cached, opts)) {
      return cached;
    }

    // Serialized so a burst of concurrent 401s collapses into one token exchange. The re-check
    // inside the lock is what does the collapsing — the lock alone would just queue the mints.
    return this.#credentials.run(async () => {
      let fresh = this.ctx.storage.kv.get<GoogleAccessToken>("accessToken");
      if (this.#tokenSatisfies(fresh, opts)) {
        return fresh;
      }

      // A mint already established that these credentials are permanently dead. Fail the same way
      // without asking Google again — see #mintFailure.
      if (this.#mintFailure && Date.now() - this.#mintFailure.at < MINT_FAILURE_COOLDOWN_MS) {
        throw this.#mintFailure.error;
      }

      // Re-read rather than closing over the outer value: the credentials may have been replaced
      // while this call waited for the lock.
      let refreshToken = this.ctx.storage.kv.get<string>("refreshToken");
      if (!refreshToken) {
        throw new Error(DISCONNECTED_ACCOUNT_MESSAGE);
      }

      // Logged before the exchange so a mint that fails or hangs still leaves a trace. The events
      // are distinct because their rates mean different things: `expiry` should tick about once per
      // token lifetime, whereas `rejected` means a token was invalidated early and the 401 retry
      // healed it — and a burst of 401s should still produce exactly one.
      logger.info("minting Google access token", {
        event: opts?.staleToken !== undefined
            ? "google.token.mint.rejected"
            : "google.token.mint.expiry",
      });

      // TODO: If new refresh token returned, use it.
      let result = await getAccessToken(refreshToken, clientId, clientSecret,
          AbortSignal.timeout(TOKEN_MINT_TIMEOUT_MS));
      if (!result.ok) {
        // Google's codes only, never its prose: they tell a revoked or expired grant
        // (`invalid_grant`) from a Google Cloud session that ran out (`invalid_rapt` or
        // `rapt_required`).
        logger.warn("Google refused to refresh an access token", {
          event: "google.token.mint.refused",
          providerError: result.reason === "policyBlocked" ? "admin_policy_enforced" : "invalid_grant",
          ...(result.reason === "revoked" && result.subtype !== undefined
              ? { providerSubtype: result.subtype } : {}),
        });
        // All are permanent, so all mark the connection dead. They differ in the remedy:
        // re-authenticating fixes a revoked grant but cannot grant a scope an admin has blocked.
        let error = new Error(refreshFailureMessage(result));
        // Recorded before notifying so only the first caller of a burst does either.
        this.#mintFailure = { error, at: Date.now() };
        this.#notifyCredentialsDead();
        throw error;
      }

      // Backstop for the credential mutators: the mutex already keeps them from interleaving with a
      // mint, so this should be unreachable. It stays because publishing a token minted against a
      // refresh token that is no longer current would resurrect a revoked account.
      if (this.ctx.storage.kv.get<string>("refreshToken") !== refreshToken) {
        logger.warn("discarded a Google access token minted against superseded credentials", {
          event: "google.token.mint.superseded",
        });
        let current = this.ctx.storage.kv.get<GoogleAccessToken>("accessToken");
        if (current) return current;
        throw new Error("Google credentials changed while refreshing. Please try again.");
      }

      this.ctx.storage.kv.put<GoogleAccessToken>("accessToken", result.token);
      return result.token;
    });
  }

  // Tell the workshop the credentials are permanently dead so the UI prompts a reconnect instead of
  // every call failing opaquely. Fire and forget — a notification failure must not mask the error.
  #notifyCredentialsDead(): void {
    let callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
    callback?.credentialsExpired().catch(notifyErr => {
      logger.warn("failed to notify credential expiry", {
        event: "credentials.expiry.notify.failed", error: notifyErr,
      });
    });
  }

  async alarm(_alarmInfo?: AlarmInvocationInfo): Promise<void> {
    await this.#credentials.run(async () => {
      if (shouldDeleteCredentialsOnAlarm(this.ctx.storage.kv)) {
        await this.#forgetHooks();
        this.ctx.storage.deleteAll();
      }
    });
  }

  async revoke(): Promise<void> {
    await this.#credentials.run(async () => {
      let refreshToken = this.ctx.storage.kv.get<string>("refreshToken");
      if (refreshToken) {
        await revokeGoogleToken(refreshToken, AbortSignal.timeout(TOKEN_REVOKE_TIMEOUT_MS));
      }
      await this.#forgetHooks();
      this.ctx.storage.deleteAlarm();
      this.ctx.storage.deleteAll();
    });
  }

  /**
   * Note that `driver` holds hooks of this account, so that disconnecting it reaches them; false,
   * noting nothing, once the account is disconnected, when no hook of it may be registered.
   */
  async trackHookDriver(driver: HookDriverRef): Promise<boolean> {
    // Serialized with disconnecting, so that a driver is either noted before the account's drivers
    // are told to drop its hooks, or refused once its credentials are gone.
    return await this.#credentials.run(async () => {
      if (!this.ctx.storage.kv.get<string>("refreshToken")) return false;
      this.ctx.storage.kv.put(`hookDriver:${driver.kind}:${driver.name}`, driver);
      return true;
    });
  }

  /**
   * Have every driver holding this account's hooks drop them. Their records are about to go with
   * the credentials, and a driver would otherwise go on reading and renewing for them, failing
   * every time. Best effort: a driver that can't be reached is logged rather than block the
   * disconnect, and drops them itself within a day, when it next asks whether the account knows of
   * it (see trackHookDriver()).
   */
  async #forgetHooks(): Promise<void> {
    const userObjectId = this.ctx.id.toString();
    const results = await Promise.allSettled(
      [...this.ctx.storage.kv.list<HookDriverRef>({ prefix: "hookDriver:" })].map(([, { kind, name }]) =>
        (kind === "gmail" ? this.ctx.exports.GmailHookDriver : this.ctx.exports.ChatHookDriver)
          .getByName(name).forgetAccount(userObjectId)));
    for (const result of results) {
      if (result.status === "rejected") {
        logger.warn("failed to drop a disconnected account's hooks", {
          event: "hooks.account.forget.failed", error: result.reason,
        });
      }
    }
  }
}

type GatekeeperUserImplProps = {
  userObjectId: string;
}

@validateRpc()
export class GatekeeperUserImpl extends WorkerEntrypoint<Env, GatekeeperUserImplProps>
                                implements GatekeeperUser {
  get #account() {
    return userAccount(this.ctx.exports, this.ctx.props.userObjectId);
  }

  async describe(): Promise<AccountDescription> {
    let tokenPromise = this.#account.getAccessToken();
    let grantedResourcesPromise = this.#account.getGrantedResourceUrlPatterns();
    let token = await tokenPromise;
    let description = await getGoogleAccountDescription(token.token);

    // A private grant is the gatekeeper's own business, never a resource the Workshop can bind.
    description.grantedResourceUrlPatterns =
      (await grantedResourcesPromise).filter(pattern => !isPrivateGrant(pattern));
    description.grantedResourceTypeIds = getGrantedResourceTypeIds(description, SUPPORTED_RESOURCES);
    return description;
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    // Contract is Promise<string | null>: never throw. The access token fetch can throw if the
    // (possibly transient sign-in) grant has been cleaned up, and the userinfo call can throw on a
    // non-2xx response — treat any failure as "no email available".
    try {
      let token = await this.#account.getAccessToken();
      if (!token) return null;
      return await getGoogleVerifiedEmail(token.token);
    } catch {
      return null;
    }
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return SUPPORTED_RESOURCES;
  }

  async getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
  }> {
    let target = parseResourceUrl(url);
    let resource = RESOURCE_BY_KIND[target.kind];
    let userObjectId = this.ctx.props.userObjectId;

    switch (target.kind) {
      case "gmail": {
        let props: GmailGatekeeperImplProps = {
          userObjectId, searchQuery: target.searchQuery, labelName: target.labelName,
        };
        return {class: this.ctx.exports.GmailGatekeeperImpl({props}), resource};
      }
      case "group": {
        let props: GmailGatekeeperImplProps = {
          userObjectId, groupAddress: target.groupAddress,
          ...(target.outsideSenders ? {groupOutsideSenders: true} : {}),
        };
        return {class: this.ctx.exports.GmailGatekeeperImpl({props}), resource};
      }
      case "doc": {
        let props: GoogleDocGatekeeperImplProps = {userObjectId, documentId: target.documentId};
        return {class: this.ctx.exports.GoogleDocGatekeeperImpl({props}), resource};
      }
      case "sheets": {
        let props: GoogleSheetsGatekeeperImplProps = {
          userObjectId, spreadsheetId: target.spreadsheetId,
        };
        return {class: this.ctx.exports.GoogleSheetsGatekeeperImpl({props}), resource};
      }
      case "slides": {
        let props: GoogleSlidesGatekeeperImplProps = {
          userObjectId, presentationId: target.presentationId,
        };
        return {class: this.ctx.exports.GoogleSlidesGatekeeperImpl({props}), resource};
      }
      case "calendar": {
        // As the picker does: every read shows events, which a free/busy role can't see.
        let tokens = new AccessTokenCache(this.#configuratorAccess().getToken);
        let api = new GoogleCalendarApi(opts => tokens.get(opts));
        if (!await api.hasCalendarRole(target.calendarId, hasCalendarReadRole)) {
          throw new Error("This Google account can't read that calendar's events. Ask its owner to share " +
            "it with at least \"See event details\", or pick a calendar the account can read.");
        }
        let props: GoogleCalendarGatekeeperImplProps = {
          userObjectId, calendarId: target.calendarId, availabilityMode: target.availabilityMode,
          ...(target.readOnly ? {readOnly: true} : {}),
          reportsSubresources: true,
        };
        return {class: this.ctx.exports.GoogleCalendarGatekeeperImpl({props}), resource};
      }
      case "bigquery": {
        let props: BigQueryGatekeeperImplProps = {
          userObjectId,
          scopedProjectId: target.projectId,
          scopedDatasetId: target.datasetId,
          scopedTableId: target.tableId,
          queryProjectId: target.queryProjectId,
        };
        return {class: this.ctx.exports.BigQueryGatekeeperImpl({props}), resource};
      }
      case "chatAccount":
      case "chatSpace":
      case "chatThread": {
        let props: GoogleChatGatekeeperImplProps = {
          userObjectId,
          ...(target.kind !== "chatAccount" ? { spaceId: target.spaceId } : {}),
          ...(target.kind === "chatThread" ? { threadId: target.threadId } : {}),
        };
        return { class: this.ctx.exports.GoogleChatGatekeeperImpl({ props }), resource };
      }
      case "tasksAccount":
      case "taskList": {
        let account = this.#account;
        // Enforce the exact parsed resource's recorded grant (grouped grants are independent).
        let granted = await account.getGrantedResourceUrlPatterns();
        if (!granted.includes(resource.urlPattern)) {
          throw new Error(
            `This Google account has not granted access to ${resource.title}. Reconnect to grant it.`,
          );
        }
        let snap = await account.getGrantedCredentialSnapshot([resource.urlPattern]);
        let { sub: accountSubject } = await getGoogleAccountProfile(async retry => {
          if (!retry) return snap.token.token;
          let next = await account.getGrantedCredentialSnapshot([resource.urlPattern], retry);
          if (next.credentialsId !== snap.credentialsId) {
            throw new Error("Google account credentials changed while creating binding.");
          }
          return next.token.token;
        });
        if ((await account.getCredentialsId()) !== snap.credentialsId) {
          throw new Error("Google account credentials changed while creating binding.");
        }
        let props: GoogleTasksGatekeeperImplProps = {
          userObjectId,
          accountSubject,
          ...(target.kind === "taskList" ? { listId: target.listId } : {}),
        };
        return { class: this.ctx.exports.GoogleTasksGatekeeperImpl({ props }), resource };
      }
      case "driveAccount":
      case "driveFolder":
      case "driveFile": {
        let scope: DriveBindingScope;
        switch (target.kind) {
          case "driveAccount": scope = { kind: "account" }; break;
          case "driveFolder": scope = { kind: "folder", folderId: target.folderId }; break;
          default: scope = { kind: "file", fileId: target.fileId };
        }
        // A binding's level is fixed in its props, so one this deployment does not allow is refused
        // here and not narrowed: narrowed, it would stay read-only after the setting was lifted.
        if (target.access === "write" && driveAccessCap(this.env) !== "write") {
          throw new Error(WRITE_CONNECTION_REFUSED);
        }
        let props: GoogleDriveGatekeeperImplProps = {
          userObjectId, scope, ...(target.access === "write" ? { access: "write" } : {}),
        };
        return { class: this.ctx.exports.GoogleDriveGatekeeperImpl({ props }), resource };
      }
    }
  }

  async describeResourceAccess(url: string): Promise<AccessDescription | undefined> {
    let target = parseResourceUrl(url);
    let resource = RESOURCE_BY_KIND[target.kind];
    if (resource.ownerOnly) return undefined;
    let account = this.#account;
    let tokens = new AccessTokenCache(
      async opts => (await account.getGrantedCredentialSnapshot([resource.urlPattern], opts)).token,
    );
    return await describeParsedResourceAccess(opts => tokens.get(opts), target);
  }

  /**
   * What a configurator reaches the account through. A grant is read on every call, since a private
   * one arrives through a pop-up while the dialog is open.
   */
  #configuratorAccess() {
    let account = this.#account;
    return {
      getToken: async (opts?: AccessTokenRequest) => await account.getAccessToken(opts),
      holds: async (grant: string) => (await account.getGrantedResourceUrlPatterns()).includes(grant),
      getTasksSnapshot: async (opts?: AccessTokenRequest) =>
        await account.getGrantedCredentialSnapshot(
          [GOOGLE_TASKS_RESOURCE.urlPattern, GOOGLE_TASK_LIST_RESOURCE.urlPattern],
          opts,
        ),
      getCredentialsId: async () => await account.getCredentialsId(),
    };
  }

  async startResourceConfigurator(
      resourceUrlPattern: string): Promise<ResourceConfiguratorFrame> {
    resourceUrlPattern = resourceTypeUrlPattern(await this.getSupportedResources(), resourceUrlPattern);
    let { getToken, holds, getTasksSnapshot, getCredentialsId } = this.#configuratorAccess();

    let frame = (iframeHtml: string, ui: RpcTarget) => ({ iframeHtml, ui: new RpcStub(ui) });
    switch (resourceUrlPattern) {
      case BIGQUERY_RESOURCE.urlPattern:
        return frame(BIGQUERY_CONFIGURATOR_HTML, new BigQueryConfiguratorUI(getToken));
      case GMAIL_RESOURCE.urlPattern:
        return frame(GMAIL_CONFIGURATOR_HTML, new GmailConfiguratorUI());
      case GOOGLE_GROUP_RESOURCE.urlPattern:
        return frame(GOOGLE_GROUP_CONFIGURATOR_HTML, new GoogleGroupConfiguratorUI(getToken, holds));
      case GOOGLE_CALENDAR_RESOURCE.urlPattern:
        return frame(CALENDAR_CONFIGURATOR_HTML, new CalendarConfiguratorUI(getToken));
      case GOOGLE_CHAT_RESOURCE.urlPattern:
        return frame(CHAT_ACCOUNT_CONFIGURATOR_HTML, new ChatAccountConfiguratorUI());
      case GOOGLE_CHAT_SPACE_RESOURCE.urlPattern:
        return frame(CHAT_SPACE_CONFIGURATOR_HTML, new ChatSpaceConfiguratorUI(getToken));
      case GOOGLE_CHAT_THREAD_RESOURCE.urlPattern:
        return frame(CHAT_THREAD_CONFIGURATOR_HTML, new ChatThreadConfiguratorUI());
      case GOOGLE_TASKS_RESOURCE.urlPattern:
      case GOOGLE_TASK_LIST_RESOURCE.urlPattern:
        return frame(TASKS_CONFIGURATOR_HTML, new TasksConfiguratorUI(getTasksSnapshot, getCredentialsId));
    }

    // One picker for the whole account and every type grouped with it: a folder, a file, or a Docs,
    // Sheets or Slides file.
    let groupedWith = SUPPORTED_RESOURCES
      .find(resource => resource.urlPattern === resourceUrlPattern)?.groupedWith;
    if (resourceUrlPattern === GOOGLE_DRIVE_RESOURCE.urlPattern ||
        groupedWith === GOOGLE_DRIVE_RESOURCE.id) {
      return frame(DRIVE_CONFIGURATOR_HTML,
        new DriveConfiguratorUI(getToken, holds, driveAccessCap(this.env) === "write"));
    }

    throw new Error(`Unsupported resource configurator type: ${resourceUrlPattern}`);
  }

  /** Every creatable type is configured by where it is created, and every savable one by where it is saved. */
  async startCreationConfigurator(
      resourceUrlPattern: string, purpose: "create" | "save" = "create"): Promise<ResourceConfiguratorFrame> {
    resourceUrlPattern = resourceTypeUrlPattern(await this.getSupportedResources(), resourceUrlPattern);
    creatableKind(resourceUrlPattern);
    let { getToken, holds } = this.#configuratorAccess();
    return {
      iframeHtml: CREATION_LOCATION_CONFIGURATOR_HTML,
      ui: new RpcStub(new CreationLocationConfiguratorUI(getToken, holds, purpose)),
    };
  }

  async saveFile(
      resourceTypeId: string, destination: string, name: string, contentType: string,
      file: ReadableStream<Uint8Array>): Promise<{ url: string }> {
    let { getToken, holds } = this.#configuratorAccess();
    let cache = new AccessTokenCache(getToken);
    try {
      return await saveFile(
        opts => cache.get(opts), holds,
        resourceTypeUrlPattern(await this.getSupportedResources(), resourceTypeId),
        destination, name, contentType, file);
    } finally {
      // Releases a file refused before it was read; a no-op once it is.
      void file.cancel().catch(() => {});
    }
  }

  async revoke(): Promise<void> {
    await this.#account.revoke();
  }

  async reconnect(): Promise<{url: string}> {
    return this.#startReconnect(await this.#account.getRequestableResourceUrlPatterns());
  }

  async #startReconnect(resourceUrlPatterns: string[]): Promise<{url: string}> {
    let initiationNonce = generateNonce();
    await this.#account.prepareReconnect(initiationNonce, resourceUrlPatterns);
    return { url: `${getBaseUrl(this.env)}/${this.ctx.props.userObjectId}/${initiationNonce}` };
  }

  async commitReconnect(stageId: string): Promise<void> {
    await this.#account.commitReconnect(stageId);
  }

  async ensureResources(resourceUrlPatterns: string[]): Promise<{url?: string}> {
    resourceUrlPatterns = resourceUrlPatterns.map(value => isPrivateGrant(value) ? value : resourceTypeUrlPattern(SUPPORTED_RESOURCES, value));
    let granted = new Set(await this.#account.getGrantedResourceUrlPatterns());
    if (resourceUrlPatterns.every(pattern => granted.has(pattern))) {
      return {};
    }

    // Union the recorded intent, not the covered subset: a resource whose scope requirements grew
    // is missing from `granted`, and asking only for what this call requested would drop it.
    let requestable = await this.#account.getRequestableResourceUrlPatterns();
    return this.#startReconnect([...new Set([...requestable, ...resourceUrlPatterns])]);
  }

  /**
   * Mint a verifier representing this account, used by the Google gatekeepers' addObserver and
   * verifyObserverAccess to confirm a prospective observer may read a bound resource. The verifier
   * carries this user's own account id, so the access checks run against the observer's *own*
   * Google token.
   */
  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    let props: GoogleVerifierProps = { userObjectId: this.ctx.props.userObjectId };
    return this.ctx.exports.GoogleVerifier({ props });
  }
}

// ---------------------------------------------------------------------------
// Verifier
//
// Every read reports what it showed as subresources, which checkSubresourceAccess answers for the
// observer's own Google account, and reuses its answers. The has*Access methods and
// verifyDriveObservations are for addObserver(), which still guards what a binding read before its
// reads reported it. They ask Google every time, except hasCalendarFreeBusyAccess: it goes through
// checkSubresourceAccess, so access it allowed can hold for 15 minutes after it is lost.
//
// The overseer only ever hands this verifier back to a Google gatekeeper, which may therefore trust
// the boolean results. Creation uses it too: getUserObjectId names the account a user approved a
// pending creation into, and applyCreation() creates the file through that account.

type GoogleVerifierProps = {
  userObjectId: string;
};

/**
 * Whether `api`'s account can open a BigQuery dataset: false when BigQuery denies it (403
 * `accessDenied`, which also hides whether it exists) or doesn't hold it (404), and a throw for any
 * other failure. BigQuery answers other refusals with 403 too (a rate limit, a quota, billing, a
 * missing scope, a disabled API), and those say nothing about the account's access.
 */
async function hasBigQueryDatasetAccess(
    api: BigQueryApi, { projectId, datasetId }: BigQueryDatasetRef): Promise<boolean> {
  try {
    await api.getDataset(projectId, datasetId);
    return true;
  } catch (error) {
    if (error instanceof BigQueryApiError &&
        (error.status === 404 || (error.status === 403 && error.reason === "accessDenied"))) {
      return false;
    }
    throw error;
  }
}

/**
 * Whether `api`'s account can open a Google Chat space, or with `members`, list its members, which
 * a space can restrict to its managers: false when Chat refuses it without giving a reason (403)
 * or doesn't hold it for the account (404), and a throw for any other failure. Chat gives a reason
 * for the refusals that say nothing about the account's access, such as a missing scope or a
 * disabled API.
 */
async function hasChatAccess(api: ChatApi, spaceName: string, members: boolean): Promise<boolean> {
  try {
    if (members) await api.listMembers(spaceName, { pageSize: 1 });
    else await api.getSpace(spaceName);
    return true;
  } catch (error) {
    if (error instanceof ChatApiError &&
        (error.status === 404 || (error.status === 403 && error.reasons.length === 0))) {
      return false;
    }
    throw error;
  }
}

/**
 * Whether a 403 from Google Tasks proves this account/token cannot read Tasks (missing scope or
 * explicit denial), rather than a transient/deployment error (rate limit, quota, disabled API, or
 * unreadable error body) that must propagate instead of poisoning the denial cache.
 */
function isDefiniteTasksAccessDenial(error: TasksApiError): boolean {
  if (error.isApiDisabled || error.isRateLimited) return false;
  if (error.reasons.some(reason =>
    reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" ||
    reason === "insufficientPermissions" ||
    reason === "forbidden"
  )) {
    return true;
  }
  return error.providerErrorRead === true && error.reasons.length === 0;
}

/**
 * Whether the account behind `getToken` is a direct member of the Google Group named `groupName`,
 * asked of Cloud Identity with that account's own token, about the address Google's userinfo
 * verified for the same token: false when it isn't one (404) or the group doesn't let it see its
 * members (403), which is all a group that shows its members only to them tells anyone else, and a
 * throw for any other failure. Two 403s say nothing about membership, and throw: the account never
 * let this app see its groups, or the deployment's project lacks the API.
 */
async function hasGoogleGroupMembership(getToken: AccessTokenProvider, groupName: string): Promise<boolean> {
  // The address and the membership are asked with one token, so both are one account's: a
  // reconnect between two tokens would have one account answer for another's address. A token
  // Google refuses (401) is replaced once, and both are asked again with the new one.
  let token = await getToken();
  let ask = async () => {
    let email = await getGoogleVerifiedEmail(token);
    if (!email) throw new Error("This Google account has no verified email address.");
    return await new CloudIdentityApi(async () => token).isDirectMember(groupName, email.toLowerCase());
  };
  let refused = (error: unknown) =>
    (error instanceof CloudIdentityApiError || error instanceof GoogleUserInfoError) && error.status === 401;
  try {
    try {
      return await ask();
    } catch (error) {
      if (!refused(error)) throw error;
      token = await getToken({forceRefresh: true, staleToken: token});
      return await ask();
    }
  } catch (error) {
    if (!(error instanceof CloudIdentityApiError) || error.status !== 403) throw error;
    if (error.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT") {
      throw new Error("A collaborator's Google account hasn't let this app see its groups. They " +
          "need to grant it access to Google Groups.", {cause: error});
    }
    if (error.reason === "SERVICE_DISABLED") throw error;
    return false;
  }
}

/**
 * Whether the account behind `getToken` can open a native file in the API that reads it (Docs,
 * Sheets or Slides): false when Google refuses it without giving a reason (403) or doesn't hold it
 * for the account (404), and a throw for any other failure. Google gives a reason for the refusals
 * that say nothing about the account's access, such as a missing scope or a disabled API, so a
 * refusal whose reasons couldn't be read throws; a 401 that survives a fresh token means the
 * credentials, not the file.
 */
async function hasNativeFileAccess(
    getToken: (opts?: AccessTokenRequest) => Promise<string>,
    { kind, fileId }: NativeFileSubresource): Promise<boolean> {
  try {
    switch (kind) {
      case "document": await new GoogleDocsApi(getToken).getDocumentMetadata(fileId); break;
      case "spreadsheet": await new GoogleSheetsApi(getToken).getSpreadsheet(fileId); break;
      case "presentation": await new GoogleSlidesApi(getToken).getPresentationTitle(fileId); break;
    }
    return true;
  } catch (error) {
    if (error instanceof GoogleApiError &&
        (error.httpStatus === 404 ||
          (error.httpStatus === 403 && error.providerErrorRead && error.providerReasons.length === 0))) {
      return false;
    }
    throw error;
  }
}

@validateRpc()
export class GoogleVerifier extends WorkerEntrypoint<Env, GoogleVerifierProps>
    implements GoogleVerifierApi {
  get #account() {
    return userAccount(this.ctx.exports, this.ctx.props.userObjectId);
  }

  // What the verifier throws reaches whoever is being admitted and the logs, so a failed refresh of
  // this account's credentials reports Google's error code, never its prose.
  async #getToken(opts?: AccessTokenRequest): Promise<string> {
    try {
      return (await this.#account.getAccessToken(opts)).token;
    } catch (error) {
      throw sanitizeTokenRefreshError(error);
    }
  }

  async hasDocAccess(documentId: string): Promise<boolean> {
    return hasNativeFileAccess(
      opts => this.#getToken(opts), { kind: "document", fileId: documentId });
  }

  async hasSpreadsheetAccess(spreadsheetId: string): Promise<boolean> {
    return hasNativeFileAccess(
      opts => this.#getToken(opts), { kind: "spreadsheet", fileId: spreadsheetId });
  }

  async hasPresentationAccess(presentationId: string): Promise<boolean> {
    return hasNativeFileAccess(
      opts => this.#getToken(opts), { kind: "presentation", fileId: presentationId });
  }

  /**
   * Observers need the roles that see private event details, not merely write access; see
   * `hasCalendarPrivateAccessRole` and the observer notes on GoogleCalendarGatekeeperImpl. From the
   * calendar list only, as when reads didn't report what they showed: their history, which may
   * hold what Gmail added, keeps the check it was disclosed under.
   */
  async hasCalendarWriterAccess(calendarId: string): Promise<boolean> {
    return new GoogleCalendarApi(opts => this.#getToken(opts))
      .hasCalendarRole(calendarId, hasCalendarPrivateAccessRole, {listedOnly: true});
  }

  /** Whether the observer's account can read the calendar's events, asked live as admission needs. */
  async hasCalendarReaderAccess(calendarId: string): Promise<boolean> {
    return new GoogleCalendarApi(opts => this.#getToken(opts)).hasCalendarRole(calendarId, hasCalendarReadRole);
  }

  async hasCalendarFreeBusyAccess(calendarId: string): Promise<boolean> {
    let [access] = await this.checkSubresourceAccess([freeBusySubresourceId(calendarId)]);
    return access;
  }

  async checkSubresourceAccess(subresources: string[]): Promise<boolean[]> {
    return await this.#account.checkSubresourceAccess(subresources);
  }

  async hasDatasetAccess(projectId: string, datasetId: string): Promise<boolean> {
    return hasBigQueryDatasetAccess(new BigQueryApi(opts => this.#getToken(opts)), { projectId, datasetId });
  }

  async hasChatSpaceAccess(spaceName: string, options: { members?: boolean } = {}): Promise<boolean> {
    let api = new ChatApi(opts => this.#getToken(opts));
    return await hasChatAccess(api, spaceName, false) &&
      (!options.members || await hasChatAccess(api, spaceName, true));
  }

  async verifyDriveObservations(observations: DriveObservation[]): Promise<DriveObserverVerdicts> {
    let granted = await this.#account.getGrantedResourceUrlPatterns();
    let baselineAllowed = hasDriveResourceGrant(granted);
    if (!baselineAllowed) return { baselineAllowed, allowed: observations.map(() => false) };

    let api = new DriveApi(opts => this.#getToken(opts));
    return {
      baselineAllowed,
      allowed: await api.checkObservations(observations),
    };
  }

  async getUserObjectId(): Promise<string> {
    return this.ctx.props.userObjectId;
  }
}

// =======================================================================================
// BigQuery Gatekeeper
// =======================================================================================
//
// Scope enforcement: when a session is scoped to a project/dataset/table, every query is
// dry-run first (via `BigQueryApi.dryRun`) and rejected if it references tables outside the
// scope. The dry-run also gives us the bytesProcessed estimate, which we cross-check against
// `maximumBytesBilled` before actually executing — defense in depth, since BigQuery will also
// enforce maximumBytesBilled server-side.

/** One BigQuery dataset, the unit at which observer access is checked. */
type BigQueryDatasetRef = { projectId: string; datasetId: string };

const BIGQUERY_SUBRESOURCE_NAMESPACE = "bigquery";

/**
 * The subresource ID a read reports for a dataset whose data it reveals:
 * `bigquery/project/<projectId>/dataset/<datasetId>`, each component escaped. A dataset ID is
 * unique only within its project, so the ID names both.
 */
function bigQueryDatasetSubresource({ projectId, datasetId }: BigQueryDatasetRef): string {
  return formatSubresourceId({
    namespace: BIGQUERY_SUBRESOURCE_NAMESPACE,
    fragments: [{ name: "project", id: projectId }, { name: "dataset", id: datasetId }],
  });
}

/** The dataset a {@link bigQueryDatasetSubresource} ID names; throws for any other ID. */
function parseBigQueryDatasetSubresource(id: string): BigQueryDatasetRef {
  let { namespace, fragments } = parseSubresourceId(id);
  if (namespace !== BIGQUERY_SUBRESOURCE_NAMESPACE || fragments.length !== 2 ||
      fragments[0].name !== "project" || fragments[1].name !== "dataset") {
    throw new Error("Not a BigQuery dataset subresource ID.");
  }
  return { projectId: fragments[0].id, datasetId: fragments[1].id };
}

type BigQueryScope = {
  /** When set, narrows the session's authority. Project is required for any narrower scope. */
  scopedProjectId?: string;
  scopedDatasetId?: string;
  scopedTableId?: string;
  /**
   * The project query jobs run in and are billed to, when it is not the scoped project: what a
   * dataset shared from a project the account holds no role in needs, since BigQuery requires
   * `bigquery.jobs.create` wherever the job runs. It changes nothing about which tables a query
   * may read, which the scope above decides.
   */
  queryProjectId?: string;
};

export type BigQueryGatekeeperImplProps = BigQueryScope & { userObjectId: string };

@validateRpc()
export class BigQueryGatekeeperImpl
    extends DurableObject<Env, BigQueryGatekeeperImplProps>
    implements Gatekeeper<BigQuerySession> {
  #getToken = accountTokens(this.ctx.exports, () => this.ctx.props.userObjectId);

  async describe(): Promise<ResourceDescription> {
    let { scopedProjectId: p, scopedDatasetId: d, scopedTableId: t, queryProjectId } = this.ctx.props;
    let path = p ? (d ? (t ? `/${p}/${d}/${t}` : `/${p}/${d}`) : `/${p}`) : "";
    let label = t ? `${p}.${d}.${t}` : d ? `${p}.${d}` : p ?? null;
    let url = new URL(`https://${BIGQUERY_HOST}${path}`);
    if (queryProjectId) url.searchParams.set(BIGQUERY_QUERY_PROJECT_PARAM, queryProjectId);
    let snippet = t
        ? `Query BigQuery table "${p}.${d}.${t}" (read-only)`
        : d
            ? `Query BigQuery dataset "${p}.${d}" (read-only)`
            : p
                ? `Query BigQuery datasets in project "${p}" (read-only)`
                : "Browse BigQuery projects and datasets (read-only)";
    return {
      url: url.toString(),
      title: label ? `BigQuery (${label})` : "BigQuery",
      snippet: queryProjectId ? `${snippet}; query jobs run in "${queryProjectId}"` : snippet,
      suggestedBindingName: "BIGQUERY",
      tsType: "BigQuerySession",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return BIGQUERY_TYPES_CODE;
  }

  async getAutoApprovableActions() {
    return [];
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<BigQuerySession> {
    return new BigQuerySessionImpl(
      new BigQueryApi(this.#getToken), approvalQueue.dup(), this.ctx.props);
  }

  /** Read-only — no side-effecting actions. */
  async applyAction(_action: number): Promise<void> {}
  async rejectAction(_action: number): Promise<void> {}
  revertAction(_action: number): Promise<void> {
    throw new Error("BigQuery gatekeeper has no writable actions to revert");
  }

  // -------------------------------------------------------------------------
  // Observers — strategy C, by dataset. Even a project- or table-scoped binding is checked
  // at dataset granularity: users may have IAM access to different datasets. Reads report each
  // dataset they reveal as a subresource, which the Workshop checks through verifyObserverAccess().
  // addObserver() checks only the datasets reads recorded before they reported them, through
  // hasDatasetAccess, which reuses no answers.

  async addObserver(_id: string, user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    let verifier = user as unknown as Fetcher<GoogleVerifierApi>;
    // Recorded as `<projectId>/<datasetId>`; "/" cannot appear in either ID.
    let datasets = recordedUnits(this.ctx.storage.kv, "observedDataset:", key => key.split("/"));
    let readable = await mapLimit(datasets, DEFAULT_CONCURRENCY,
      ([projectId, datasetId]) => verifier.hasDatasetAccess(projectId, datasetId));
    let denied = readable.indexOf(false);
    if (denied >= 0) {
      throw new Error(
        "This collaborator does not have access to the BigQuery dataset " +
        `\`${datasets[denied].join(".")}\`, whose data this workspace has read, so they cannot be ` +
        "allowed to observe it.");
    }
  }

  async removeObserver(id: string): Promise<void> {
    forgetObserver(this.ctx.storage.kv, id);
  }

  /**
   * Checks the dataset subresources reads report, failing the whole call for any other ID. Each
   * observer's UserAccount answers whether its own token has IAM access to every dataset, reusing
   * recent answers (see UserAccount.checkSubresourceAccess).
   */
  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    for (let id of subresources) parseBigQueryDatasetSubresource(id);
    return verifyGoogleSubresourceAccess(observers, subresources);
  }
}

/**
 * The project, dataset or table a call is about: the one the connection is scoped to, which the
 * call may only repeat, or else the one it names.
 */
function inScope(
    scoped: string | undefined, named: string | undefined, doing: string, required: string): string {
  if (scoped && named && named !== scoped) {
    throw new Error(`Cannot ${doing} "${named}" — this connection is scoped to "${scoped}".`);
  }
  let id = scoped ?? named;
  if (!id) throw new Error(`${required} when the session is unscoped.`);
  return id;
}

@validateRpc()
class BigQuerySessionImpl extends RpcTarget implements BigQuerySession {
  #api: BigQueryApi;
  #approvalQueue: RpcStub<ApprovalQueue>;
  #scope: BigQueryScope;

  constructor(api: BigQueryApi, approvalQueue: RpcStub<ApprovalQueue>, scope: BigQueryScope) {
    super();
    this.#api = api;
    this.#approvalQueue = approvalQueue;
    this.#scope = scope;
  }

  // Authorize an observation, reporting as subresources the datasets whose data it reveals, which
  // the Workshop checks collaborators against. Use for every read; pass an empty `datasets` for
  // reads that reveal none (e.g. echoing the scoped project id).
  async #authorizeDatasets(
    datasets: BigQueryDatasetRef[], description: { title: string; description: string },
  ): Promise<void> {
    await this.#approvalQueue.authorizeObservation({
      ...description,
      containsRestrictedData: true,
      subresources: [...new Set(datasets.map(bigQueryDatasetSubresource))],
    });
  }

  // --- helpers -----------------------------------------------------------

  // The project every query job runs in and is billed to: the connection's query project when it
  // names one, else the scoped project. Fixed by the connection, never by the caller. BigQuery
  // requires `bigquery.jobs.create` here, which a dataset shared from another project does not
  // grant, so a connection to such a dataset names a project of the account's own.
  #billingProject(): string {
    if (this.#scope.queryProjectId) return this.#scope.queryProjectId;
    if (this.#scope.scopedProjectId) return this.#scope.scopedProjectId;
    throw new Error(
      "This session is not scoped to a project. Connect to a specific BigQuery project " +
      "(e.g. https://bigquery.googleapis.com/my-project) to run queries.");
  }

  // The default dataset lives in the data's project, whichever project the job runs in, so an
  // unqualified table name resolves where the connection points.
  #jobDefaultDataset(datasetId: string | undefined): BigQueryDatasetRef | undefined {
    return datasetId ? { projectId: this.#scope.scopedProjectId!, datasetId } : undefined;
  }

  // BigQuery's answer when the account cannot create jobs in the billing project, said in terms of
  // what the user can do about it; the gatekeeper's own cross-project checks never reach BigQuery.
  async #asJob<T>(billingProject: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof BigQueryApiError && error.status === 403 &&
          error.reason === "accessDenied" && error.message.includes("bigquery.jobs.create")) {
        throw new Error(
          `This Google account cannot run query jobs in project "${billingProject}" (it lacks ` +
          "bigquery.jobs.create there), which BigQuery requires of every query, including a dry run. " +
          "Reconnect this BigQuery resource choosing a project of yours to run queries in; it can " +
          "still read this data, and that project is billed instead.", { cause: error });
      }
      throw error;
    }
  }

  #effectiveDataset(opts: { defaultDataset?: string } | undefined): string | undefined {
    if (this.#scope.scopedDatasetId) {
      if (opts?.defaultDataset && opts.defaultDataset !== this.#scope.scopedDatasetId) {
        throw new Error(
          `Cannot override defaultDataset to "${opts.defaultDataset}" — this connection is ` +
          `scoped to "${this.#scope.scopedDatasetId}".`);
      }
      return this.#scope.scopedDatasetId;
    }
    return opts?.defaultDataset;
  }

  // Note: callers can still probe whether out-of-scope tables exist by attempting queries
  // and observing which error class fires (out-of-scope vs. not-found vs. DML-rejected).
  // The data is protected; the namespace is partly leaky.
  #checkScopedTables(referenced: string[]): void {
    if (!this.#scope.scopedProjectId) throw new Error("BigQuery queries require a project-scoped binding.");
    // Empty referencedTables is fine for project-only scope (e.g. `SELECT 1`,
    // `SELECT CURRENT_TIMESTAMP()`) — there are no tables to scope-check. Only require
    // at least one referenced table when the binding narrows to a specific dataset or
    // table, since otherwise there's nothing to verify the scope against.
    if (referenced.length === 0) {
      if (this.#scope.scopedDatasetId || this.#scope.scopedTableId) {
        throw new Error(
          "BigQuery dry run did not report any referenced tables; refusing to execute because " +
          "resource scope cannot be verified.");
      }
      return;
    }
    for (let ref of referenced) {
      let parts = ref.split(".");
      if (parts.length !== 3) {
        throw new Error(`Could not parse referenced table "${ref}".`);
      }
      let [proj, ds, tbl] = parts;
      if (proj !== this.#scope.scopedProjectId) {
        throw new Error(
          `Query references project "${proj}" but this connection is scoped to ` +
          `"${this.#scope.scopedProjectId}".`);
      }
      if (this.#scope.scopedDatasetId && ds !== this.#scope.scopedDatasetId) {
        throw new Error(
          `Query references dataset "${proj}.${ds}" but this connection is scoped to ` +
          `"${this.#scope.scopedProjectId}.${this.#scope.scopedDatasetId}".`);
      }
      if (this.#scope.scopedTableId && tbl !== this.#scope.scopedTableId) {
        throw new Error(
          `Query references table "${ref}" but this connection is scoped to ` +
          `"${this.#scope.scopedProjectId}.${this.#scope.scopedDatasetId}.${this.#scope.scopedTableId}".`);
      }
    }
  }

  #assertReadOnlyEstimate(estimate: {
    statementType?: string;
    ddlOperationPerformed?: string;
    hasScript: boolean;
    hasDmlStats: boolean;
    referencedRoutines?: string[];
  }): void {
    if (estimate.hasScript || estimate.statementType === "SCRIPT") {
      throw new Error("Only single-statement read-only SELECT queries are allowed.");
    }
    if (estimate.ddlOperationPerformed) {
      throw new Error("DDL statements are not allowed.");
    }
    if (estimate.hasDmlStats) {
      throw new Error("DML statements are not allowed.");
    }
    // Allowlist (fail-closed): require an explicit SELECT statementType. BigQuery's dry-run
    // doesn't always populate statementType for every form, so a missing value should be
    // treated as "unknown" and rejected — not assumed safe just because the explicit DDL/DML
    // guards above didn't trip.
    if (!estimate.statementType) {
      throw new Error(
        "BigQuery dry run did not report a statement type; refusing to execute.");
    }
    if (estimate.statementType !== "SELECT") {
      throw new Error(
        `Only read-only SELECT queries are allowed (got ${estimate.statementType}).`);
    }
    if (estimate.referencedRoutines && estimate.referencedRoutines.length > 0) {
      throw new Error(
        "Queries that reference routines are not allowed because their data access cannot " +
        "be scoped by referencedTables.");
    }
  }

  /**
   * Dry-runs a query, refusing it unless it only reads and only within scope. A dry run is free,
   * and its `referencedTables`, parsed by Google's own SQL engine, are the only reliable way to
   * check the scope of arbitrary SQL. `datasets` holds those tables' datasets.
   */
  async #estimate(
    billingProject: string, sql: string, defaultDataset: string | undefined,
    params: BigQueryQueryOptions["params"],
  ) {
    let estimate = await this.#asJob(billingProject, () => this.#api.dryRun(billingProject, sql, {
      defaultDataset: this.#jobDefaultDataset(defaultDataset), params,
    }));
    this.#assertReadOnlyEstimate(estimate);
    this.#checkScopedTables(estimate.referencedTables);
    let datasets = estimate.referencedTables.map(table => {
      let [projectId, datasetId] = table.split(".");
      return { projectId, datasetId };
    });
    return { estimate, datasets };
  }

  // --- API ---------------------------------------------------------------

  async query(sql: string, opts?: BigQueryQueryOptions): Promise<BigQueryQueryResult> {
    let billingProject = this.#billingProject();
    let defaultDataset = this.#effectiveDataset(opts);
    let maxBytes = opts?.maximumBytesBilled ?? DEFAULT_MAX_BYTES_BILLED;

    let { estimate, datasets } = await this.#estimate(billingProject, sql, defaultDataset, opts?.params);
    if (estimate.bytesProcessed > maxBytes) {
      throw new Error(
        `Query would process ${(estimate.bytesProcessed / 1e9).toFixed(2)} GB, exceeding the ` +
        `limit of ${(maxBytes / 1e9).toFixed(2)} GB. Pass a higher \`maximumBytesBilled\` to ` +
        `override.`);
    }

    let preview = sql.replace(/\s+/g, " ").trim().slice(0, 200);
    await this.#authorizeDatasets(datasets, {
      title: `BigQuery query: ${preview}`,
      description:
        `SQL preview: \`${preview}\`${sql.length > preview.length ? "..." : ""}\n` +
        (defaultDataset ? `Default dataset: \`${defaultDataset}\`\n` : "") +
        `Billing project: \`${billingProject}\`\n` +
        `Referenced tables: ${estimate.referencedTables.join(", ")}\n` +
        `Estimated bytes processed: ${estimate.bytesProcessed.toLocaleString()}\n` +
        `Maximum bytes billed: ${maxBytes.toLocaleString()}.`,
    });

    return this.#asJob(billingProject, () => this.#api.query(billingProject, sql, {
      ...opts,
      defaultDataset: this.#jobDefaultDataset(defaultDataset),
      maximumBytesBilled: maxBytes,
    }));
  }

  async dryRun(
    sql: string,
    opts?: Pick<BigQueryQueryOptions, "defaultDataset" | "params">,
  ): Promise<BigQueryDryRunResult> {
    let billingProject = this.#billingProject();
    let defaultDataset = this.#effectiveDataset(opts);

    let { estimate, datasets } = await this.#estimate(billingProject, sql, defaultDataset, opts?.params);

    let preview = sql.replace(/\s+/g, " ").trim().slice(0, 100);
    await this.#authorizeDatasets(datasets, {
      title: `BigQuery dry run: ${preview}`,
      description:
        `Estimated bytes processed: ${estimate.bytesProcessed.toLocaleString()}\n` +
        `Referenced tables: ${estimate.referencedTables.join(", ") || "(none)"}`,
    });

    return estimate;
  }

  async getProject(): Promise<BigQueryProject> {
    let result: BigQueryProject = { projectId: this.#scope.scopedProjectId! };
    // Echoes the project id the Gadget was bound to — reveals no dataset data, so no attribution.
    await this.#authorizeDatasets([], {
      title: "Get BigQuery project",
      description: `Returned the scoped project: \`${this.#scope.scopedProjectId}\`.`,
    });
    return result;
  }

  async listDatasets(projectId?: string): Promise<BigQueryDataset[]> {
    let p = inScope(this.#scope.scopedProjectId, projectId, "list datasets in", "listDatasets requires a projectId");

    if (this.#scope.scopedDatasetId) {
      let dataset = await this.#api.getDataset(p, this.#scope.scopedDatasetId);
      await this.#authorizeDatasets([{ projectId: p, datasetId: this.#scope.scopedDatasetId }], {
        title: `List datasets in ${p}`,
        description: `Returned scoped dataset \`${p}.${this.#scope.scopedDatasetId}\` (1 dataset).`,
      });
      return [dataset];
    }

    let result = await this.#api.listDatasets(p);
    // Listing reveals each dataset's existence/name, so attribute to all of them.
    await this.#authorizeDatasets(result.map(ds => ({ projectId: p, datasetId: ds.datasetId })), {
      title: `List datasets in ${p}`,
      description: `Listed ${result.length} dataset(s) in \`${p}\`.`,
    });
    return result;
  }

  async listTables(datasetId?: string, projectId?: string): Promise<BigQueryTable[]> {
    let p = inScope(this.#scope.scopedProjectId, projectId, "list tables in project", "listTables requires a projectId");
    let d = inScope(this.#scope.scopedDatasetId, datasetId, "list tables in dataset", "listTables requires a datasetId");

    if (this.#scope.scopedTableId) {
      let { table } = await this.#api.getTable(p, d, this.#scope.scopedTableId);
      await this.#authorizeDatasets([{ projectId: p, datasetId: d }], {
        title: `List tables in ${p}.${d}`,
        description: `Returned scoped table \`${p}.${d}.${this.#scope.scopedTableId}\` (1 table).`,
      });
      return [table];
    }

    let result = await this.#api.listTables(p, d);
    await this.#authorizeDatasets([{ projectId: p, datasetId: d }], {
      title: `List tables in ${p}.${d}`,
      description: `Listed ${result.length} table(s) in \`${p}.${d}\`.`,
    });
    return result;
  }

  async describeTable(
    tableId?: string,
    datasetId?: string,
    projectId?: string,
  ): Promise<{ table: BigQueryTable; schema: BigQueryField[] }> {
    let p = inScope(this.#scope.scopedProjectId, projectId, "describe table in project", "describeTable requires a projectId");
    let d = inScope(this.#scope.scopedDatasetId, datasetId, "describe table in dataset", "describeTable requires a datasetId");
    let t = inScope(this.#scope.scopedTableId, tableId, "describe table", "describeTable requires a tableId");

    let result = await this.#api.getTable(p, d, t);
    await this.#authorizeDatasets([{ projectId: p, datasetId: d }], {
      title: `Describe ${p}.${d}.${t}`,
      description:
        `Described table \`${p}.${d}.${t}\` (${result.schema.length} columns).`,
    });
    return result;
  }
}
