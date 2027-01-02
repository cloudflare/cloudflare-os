import { WorkerEntrypoint, DurableObject, RpcTarget, RpcStub } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import { GatekeeperUser, GatekeeperUserVerifier, GatekeeperVendor as GatekeeperVendorIface, Gatekeeper, ResourceDescription, ApprovalQueue, ObservationDescription, VendorDescription, GatekeeperConnectCallback, GatekeeperConnectOptions, AccountDescription, SupportedResource, ResourceConfiguratorFrame, Cursor, ActionKind, GitCache, workerVersionTag, type ActionDescription, type ConnectHandoff, type AccessDescription, resourceTypeUrlPattern, requestedResourceUrlPatterns, getGrantedResourceTypeIds } from '@gadgets/workshop-shared/gatekeeper';
import type { UiModule } from "@gadgets/workshop-shared/gadget-ui";
import { describeDriveAccess, describeParsedResourceAccess } from "./preflight";
import { ActionJournal } from "@gadgets/gatekeeper-kit/actions";
import { ActionFileStore, type ActionFileReference } from "@gadgets/gatekeeper-kit/action-files";
import { cardExcerpt, html, type SafeHtml } from "@gadgets/gatekeeper-kit/action-card";
import { buildDescription, codeSpan } from "@gadgets/gatekeeper-kit/action-description";
import { connectHandoffPageHtml, htmlResponse } from "@gadgets/gatekeeper-kit/connect-pages";
import { KvTtlCache } from "@gadgets/gatekeeper-kit/cache";
import { SingleFlight } from "@gadgets/gatekeeper-kit/single-flight";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import { commitStagedCredentials, stageCredentials } from "@gadgets/gatekeeper-kit/credential-stage";
import { clearCredentialExpiryLatch, notifyCredentialsExpiredOnce } from "@gadgets/gatekeeper-kit/credential-expiry";
import {
  PreviewOAuth,
  PreviewOAuthConfigurationError,
  type PreviewOAuthState,
} from "@gadgets/gatekeeper-kit/preview-oauth";
import { mapLimit } from "@gadgets/gatekeeper-kit/observers";
import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import { exchangeAuthCode, getAccessToken, getGoogleAccountDescription, getGoogleAccountProfile, getGoogleVerifiedEmail, GoogleAccessToken, GoogleUserInfoError, RefreshFailure, revokeGoogleToken } from "./google-api";
import type { GoogleDocEditSession, GoogleDocReadSession } from "./docs-types";
import { GoogleDocsApi } from "./docs-api";
import { GoogleSheetsApi } from "./sheets-api";
import { GoogleSlidesApi } from "./slides-api";
import { GoogleApiError } from "./google-response";
import {
  boundProps, createFileOnce, creationAction, isSimulated, newFileTitle, UNCREATED_FILE_ID,
  type SimulatedFileProps,
} from "./creation";
import {
  getGoogleSlidesTypesCode, GooglePresentationReadSessionImpl, GooglePresentationSessionImpl,
  type GoogleSlidesGatekeeperImplProps,
} from "./slides";
import {
  getGoogleSheetsTypesCode, GoogleSpreadsheetReadSessionImpl, GoogleSpreadsheetSessionImpl,
  type GoogleSheetsGatekeeperImplProps,
} from "./sheets";
import type { GooglePresentationReadSession } from "./slides-read-types";
import type { GooglePresentationSession } from "./slides-types";
import SLIDES_READ_TYPES_CODE from "./slides-read-types.txt";
import SLIDES_TYPES_CODE from "./slides-types.txt";
import DOCS_TYPES_CODE from "./docs-types.txt";
import SHEETS_TYPES_CODE from "./sheets-types.txt";
import type { GoogleSpreadsheetReadSession } from "./sheets-read-types";
import type { GoogleSpreadsheetSession } from "./sheets-types";
import SHEETS_READ_TYPES_CODE from "./sheets-read-types.txt";
import {
  DriveApi, DriveApiRequestError, isDriveCommentId, isInsufficientScope, lacksFileContentAccess,
  MAX_BATCH_FILES, type DrivePermissionRecord,
} from "./drive-api";
import {
  DRIVE_ACTIONS, pendingFile, pendingFilesInto, pendingNameInto, waitingFile, type DriveAction,
  type DriveActions, type DriveQueue,
} from "./drive-actions";
import {
  DriveFileEditors, editedFile, editorOfMimeType, editorOfTag, type DriveEditorName,
} from "./drive-editors";
import { DRIVE_PREVIEW_FILES } from "./previews/files";
import {
  checkSuggestion, composeComment, composeReply, composeResolve, requireQuote, savedDoc,
  selectTab,
} from "./drive-comment-body";
import {
  ALREADY_RESOLVED, COMMENT_NOT_FOUND, commentEntries, commentParent, hasPendingResolve,
  overlayPending,
  pendingComment, pendingCommentRefusal, pendingReply, pendingSuggestion, readLiveComment,
  REPLY_RESOLVE_PENDING, RESOLVE_PENDING, toDriveComment, type CommentTargetPayload,
  type DriveCommentActions,
} from "./drive-comments";
import {
  hasPendingMove, MOVE_DESTINATION_WAITING, MOVE_PENDING, MOVE_WAITING,
} from "./drive-moves";
import {
  hasPendingRename, newFileName, RENAME_PENDING, RENAME_SAME_NAME, RENAME_TRASHED,
} from "./drive-renames";
import {
  DRIVE_COPIES, DRIVE_EXPORT_COPIES, FILE_WAITING, importLimitRefusal, madeFiles, NAMES_NO_FILE,
  pendingActionId, planCopy, requireCopyOptions, simulatedCopy,
} from "./drive-copies";
import {
  captureUpload, DRIVE_UPLOADS, NAME_WAITING, ReadHeldUploads, replacedFile, replacedVersion,
  requireConvertible, requireUploadOptions, UPLOAD_FILE_STORE, UPLOAD_GRACE_MS, uploadBytes,
  uploadContentType, uploadConversion, uploadEntry, uploadFileOf, type DriveUploadAction,
} from "./drive-uploads";
import {
  ACCESS_WAITING_CHANGE, ACCESS_WAITING_REMOVE, CHANGE_PENDING, checkAccessName, checkShare,
  hasPendingChange, hasPendingShare, overlayPendingAccess, pendingAccess, pendingAccessRefusal,
  planShare, planUnshare, planUpdate, readPermissions, SHARE_PENDING, toAccessEntries,
} from "./drive-sharing";
import {
  actorFence, driveAccessCap, isPendingId, proveTarget, readForApproval, readOnlyRefusal,
  shownFileName, writeAttempts, writeRefusal, WRITE_CONNECTION_REFUSED, WRITES_GRANT_MISSING,
  type DriveActor, type DriveWriteTargetPayload, type QueuedWrite,
} from "./drive-writes";
import {
  CONVERSION_FAILED, pdfConverter, pdfUpload, releasedAtEnd, TranscriptionRefusal,
  type PdfConverter, type PdfRangeReader, type PdfRead,
} from "./drive-pdf";
import {
  downloadableFile, exactRange, exportMimeType, fileReadRange, FILE_CHANGED, fromByte, handOver,
  idleTimed, type OpenedFileRead,
} from "./drive-file-read";
import { driveObserverTracker, scopeRoot, type DriveObservation } from "./drive-observers";
import {
  DOCS_SUBRESOURCE_NAMESPACE, DRIVE_SUBRESOURCE_NAMESPACE, parseFileSubresource,
  requireFileSubresources, SHEETS_SUBRESOURCE_NAMESPACE, SLIDES_SUBRESOURCE_NAMESPACE,
  type DriveUnit, type FileSubresource, type NativeFileSubresource,
} from "./file-subresources";
import { outsideScope, readFolderRoot, type FolderLocation } from "./drive-folder-scope";
import {
  COPY_SINGLE_FILE, driveModifiedTime, DriveFolderSessionCore, DriveSessionCore,
  GOOGLE_DOC_MIME_TYPE, GOOGLE_SHEET_MIME_TYPE, GOOGLE_SLIDES_MIME_TYPE, MOVE_INTO_ITSELF,
  MOVE_SINGLE_FILE, PDF_MIME_TYPE, requireDriveBindingScope, type DriveBindingScope,
  type DriveCore, type DriveFolderSessionCoreOptions, type DriveUploadDestination,
  type DriveWriteTarget, type NativeRead, type NativeReadOptions, type SimulatedEntry,
  type SimulatedListing, UPLOAD_SINGLE_FILE,
} from "./drive-session";
import type {
  DocSuggestion, DriveAccess, DriveComment, DriveCommentOptions, DriveCommentReply,
  DriveCopyOptions, DriveEntry, DriveUploadOptions,
  DriveExport, DriveExportFormat, DriveFileBytes, DriveFileReadOptions, DriveGrantee,
  DriveListOptions, DrivePdfText, DriveScope,
  DriveSessionSearchQuery, DriveShareOptions, DriveShareRole,
  DriveSuggestEditOptions, GoogleDriveFolderReadSession, GoogleDriveFolderSession,
  GoogleDriveReadSession, GoogleDriveSession,
} from "./drive-types";
import { ChatApi, ChatApiError } from "./chat-api";
import { verifyGoogleSubresourceAccess, type GoogleVerifierApi } from "./google-verifier-types";
import { CloudIdentityApi, CloudIdentityApiError } from "./cloud-identity-api";
import { BigQueryApi, BigQueryApiError, DEFAULT_MAX_BYTES_BILLED } from "./bigquery-api";
import {
  BigQueryDataset, BigQueryDryRunResult, BigQueryField, BigQueryProject,
  BigQueryQueryOptions, BigQueryQueryResult, BigQuerySession, BigQueryTable,
} from "./bigquery-types";
import {
  calendarEventOverlaps, calendarEventSortKey, CONTACTS_CALENDAR_SUFFIX, eventPatchToGoogle,
  GoogleCalendarApi, GoogleCalendarApiError, hasCalendarPrivateAccessRole, hasCalendarReadRole,
  hasCalendarWriteRole, MAX_FREE_BUSY_CALENDARS, validateCalendarTimeWindow,
  type EventSharing, type LiveCalendarEvent,
} from "./calendar-api";
import {
  CALENDAR_EVENTS_ACTION, CALENDAR_INVITATIONS_ACTION, createEventVerdict, updateEventVerdict,
} from "./calendar-verdict";
import type {
  CalendarAvailabilityMode, CalendarEvent, CalendarEventDraft, CalendarEventPatch,
  CalendarListEventsOptions, CalendarSendUpdates, CalendarTime, GoogleCalendarCapabilities,
  GoogleCalendarInfo, GoogleCalendarReader, GoogleCalendarSession, PersonAvailability,
} from "./calendar-types";
import TYPES_CODE from "./types.txt";
import CHAT_TYPES_CODE from "./chat-types.txt";
import DOCS_READ_TYPES_CODE from "./docs-read-types.txt";
import BIGQUERY_TYPES_CODE from "./bigquery-types.txt";
import CALENDAR_TYPES_CODE from "./calendar-types.txt";
import DRIVE_READ_TYPES_CODE from "./drive-read-types.txt";
import DRIVE_TYPES_CODE from "./drive-types.txt";
import COMMENT_TYPES_CODE from "./comment-types.txt";
import {
  BigQueryConfiguratorUI,
  CalendarConfiguratorUI,
  ChatAccountConfiguratorUI,
  ChatAppSpaceConfiguratorUI,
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
import CHAT_APP_SPACE_CONFIGURATOR_HTML from "./generated/chat-app-space-configurator-ui.txt";
import CHAT_THREAD_CONFIGURATOR_HTML from "./generated/chat-thread-configurator-ui.txt";
import GMAIL_CONFIGURATOR_HTML from "./generated/gmail-configurator-ui.txt";
import GOOGLE_GROUP_CONFIGURATOR_HTML from "./generated/google-group-configurator-ui.txt";
import DRIVE_CONFIGURATOR_HTML from "./generated/drive-configurator-ui.txt";
import CREATION_LOCATION_CONFIGURATOR_HTML from "./generated/creation-location-configurator-ui.txt";
import TASKS_CONFIGURATOR_HTML from "./generated/tasks-configurator-ui.txt";
import GOOGLE_LOGO_SVG from "./google-logo.svg";
import { obsContext } from "./observability.js";
import { AccessTokenCache, AccessTokenRequest, ACCESS_TOKEN_EXPIRY_SAFETY_MS, type AccessTokenProvider, untilAborted } from "./auth-retry";
import { Mutex } from "./mutex";
import { PendingActionStore } from "./pending-actions";
import type { GoogleDocSnapshot } from "./doc-actions";
import {
  docSourceUnder, driveDocSource, getGoogleDocTypesCode, GoogleDocEditSessionImpl,
  GoogleDocReadSessionImpl, type DocFreshness, type DocSource, type GoogleDocGatekeeperImplProps,
} from "./docs";
import { GoogleTasksApi, TasksApiError } from "./tasks-api";
import { inHandDocCopies, lazyDocStore, type DriveDocCopies } from "./docs-copy";
import { ReadGate } from "./read-gate";
import {
  getGoogleTasksTypesCode, GoogleTasksGatekeeperImpl, parseTasksSubresource,
  sanitizeTokenRefreshError, TASKS_SUBRESOURCE_NAMESPACE,
  type GoogleTasksGatekeeperImplProps, type TasksSubresource,
} from "./tasks";
import { saveFile } from "./save-file";
import {
  BIGQUERY_HOST, BIGQUERY_QUERY_PROJECT_PARAM, BIGQUERY_RESOURCE, GMAIL_RESOURCE, GOOGLE_CALENDAR_RESOURCE,
  GOOGLE_CHAT_APP_SPACE_RESOURCE, GOOGLE_CHAT_RESOURCE, GOOGLE_CHAT_SPACE_RESOURCE, GOOGLE_CHAT_THREAD_RESOURCE,
  GOOGLE_DRIVE_RESOURCE, GOOGLE_GROUP_RESOURCE, GOOGLE_TASK_LIST_RESOURCE, GOOGLE_TASKS_RESOURCE,
  RESOURCE_BY_KIND,
  supportedResources, creatableKind, nativeFileUrl,
  DRIVE_WRITES_GRANT, grantedResourceUrlPatterns, hasDriveResourceGrant, isPrivateGrant,
  parseResourceUrl, recordedResourceUrlPatterns, type DriveAccessLevel, type RecordedResourceGrant,
} from "./resources";

import {
  beginStoredOAuthFlow, claimStoredOAuthFlow, mergeGrantedResources, prepareOAuthFlow,
  shouldDeleteCredentialsOnAlarm, type OAuthFlowMode,
} from "./oauth-flow";
import {
  DEFAULT_CONCURRENCY, mapWithConcurrency, type ObserverBatchResult, ObserverTracker,
} from "./observers";
import type {Pager} from "./cursor";
import {
  getBasePath,
  getBaseUrl,
  getGoogleOAuthCallbackUri,
  type GoogleOAuthEnv,
} from "./oauth";
import {
  DOCS_TYPES_MODULE_PREFIX, DRIVE_READ_TYPES_MODULE_PREFIX, DRIVE_TYPES_MODULE_PREFIX,
  GMAIL_TYPES_MODULE_PREFIX, SHEETS_TYPES_MODULE_PREFIX, SLIDES_TYPES_MODULE_PREFIX,
  stripTypeModulePrefix, TASK_LIST_TYPES_MODULE_PREFIX,
} from "./type-bundle";


export { GoogleDocGatekeeperImpl } from "./docs";
export { GoogleTasksGatekeeperImpl };

let driveReadAgentTypesCode: string | undefined;
let driveAgentTypesCode: string | undefined;

/** The Drive read declarations, which every Drive binding's bundle holds. */
function getDriveReadAgentTypesCode(): string {
  return driveReadAgentTypesCode ??= stripTypeModulePrefix(
    DRIVE_READ_TYPES_CODE, DRIVE_READ_TYPES_MODULE_PREFIX);
}

/** The Drive write declarations, which only a read and write binding's bundle adds. */
function getDriveAgentTypesCode(): string {
  return driveAgentTypesCode ??= stripTypeModulePrefix(DRIVE_TYPES_CODE, DRIVE_TYPES_MODULE_PREFIX);
}

/**
 * A Drive binding's bundle: the native read types, the comment declarations and the Drive reads,
 * with, for `write`, the editable native sessions and the Drive writes.
 */
function getGoogleDriveTypesCode(write: boolean): string {
  return [
    DOCS_READ_TYPES_CODE, SHEETS_READ_TYPES_CODE, SLIDES_READ_TYPES_CODE, COMMENT_TYPES_CODE,
    getDriveReadAgentTypesCode(),
    ...(write ? [
      stripTypeModulePrefix(DOCS_TYPES_CODE, DOCS_TYPES_MODULE_PREFIX),
      stripTypeModulePrefix(SHEETS_TYPES_CODE, SHEETS_TYPES_MODULE_PREFIX),
      stripTypeModulePrefix(SLIDES_TYPES_CODE, SLIDES_TYPES_MODULE_PREFIX),
      getDriveAgentTypesCode(),
    ] : []),
  ].join("\n");
}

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
export { GoogleSheetsGatekeeperImpl } from "./sheets";
export { GoogleSlidesGatekeeperImpl } from "./slides";
import { chatHooksConfigured, handlePubSubPush, type PushHooksEnv } from "./pubsub-push";
import { chatAppConfigured, chatAppTokens, handleChatAppEvent, type ChatAppEnv } from "./chat-app";

// Vendor id = GATEKEEPER_<NAME> binding suffix (lowercased).
const VENDOR_ID = "google";
const logger = obsContext.createLogger({
  component: "gatekeeper.google", vendorId: VENDOR_ID,
});
const driveLogger = obsContext.createLogger({
  component: "gatekeeper.google.drive", vendorId: VENDOR_ID,
});

const NONCE_BYTES = 32;

// Ceilings on the OAuth round trips that run while holding the credential mutex. Each must be
// bounded: an unbounded hang keeps the mutex, and every caller waiting for a token then queues
// behind it.
const TOKEN_MINT_TIMEOUT_MS = 20 * 1000;
/** How long getGrantedAccountSubject() waits for Google to name the connected account. */
const ACCOUNT_SUBJECT_TIMEOUT_MS = 10 * 1000;
/**
 * The credential generation Google refused to refresh for good, recorded as `credentialsDead`;
 * with `retryAfter` when it may be asked again then, as for an admin's block.
 */
type CredentialsDead = { credentialsId: string; retryAfter?: number };
/**
 * A restoration of `credentialsId` the Workshop has not yet acknowledged, recorded as
 * `restoreNotifyPending`; `id` tells one restoration from a later one of the same credentials.
 */
type RestoreNotice = { credentialsId: string; id: string };
const AUTH_CODE_EXCHANGE_TIMEOUT_MS = 30 * 1000;
const TOKEN_REVOKE_TIMEOUT_MS = 10 * 1000;

/**
 * The longest an upload's Drive reads wait, all told, between keeping its bytes and queueing it:
 * until it is queued there is no action to reject, so nothing else could free them.
 */
const HELD_UPLOAD_READ_MAX_MS = 30 * 1000;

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

function hexEncode(bytes: Uint8Array): string {
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

function generateNonce(): string {
  return hexEncode(crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
}

/** The random bytes of a native copy's or a converted upload's token, by which a look finds what it made. */
const TOKEN_BYTES = 16;

/** A native copy's or a converted upload's token. */
function generateToken(): string {
  return hexEncode(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)));
}


// Declare optional environment variables here since they may be omitted from wrangler.jsonc.
type Env = Cloudflare.Env & GoogleOAuthEnv & PushHooksEnv & ChatAppEnv & {
  // OAuth app credentials (wrangler secrets / .dev.vars); not in wrangler.jsonc.
  CLIENT_ID?: string;
  CLIENT_SECRET?: string;
  // `write` (the default) or `read`: the most this deployment lets a Drive connection do.
  GOOGLE_DRIVE_ACCESS?: string;
}

// =======================================================================================

const INVALID_LINK_HTML = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Authorization Link Expired</title>
  </head>
  <body style="font-family: system-ui, -apple-system, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; background: #f5f5f5;">
    <div style="max-width: 520px; padding: 2rem; background: white; border-radius: 8px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); text-align: center;">
      <h1 style="color: #d97706; font-size: 1.5rem; margin: 0 0 1rem 0;">Authorization Link Expired</h1>
      <p style="color: #555; line-height: 1.6; margin: 0 0 1.5rem 0;">This authorization link is invalid or has expired. Please return to Cloudflare OS and try again.</p>
      <button onclick="window.close()" style="padding: 0.5rem 1.5rem; background: #d97706; color: white; border: none; border-radius: 4px; font-size: 1rem; cursor: pointer;">Close</button>
    </div>
  </body>
</html>`;

const NOT_CONFIGURED_HTML = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Configuration Required</title>
  </head>
  <body style="font-family: system-ui, -apple-system, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; background: #f5f5f5;">
    <div style="max-width: 520px; padding: 2rem; background: white; border-radius: 8px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); text-align: center;">
      <h1 style="color: #d97706; font-size: 1.5rem; margin: 0 0 1rem 0;">Google Gatekeeper Not Configured</h1>
      <p style="color: #555; line-height: 1.6; margin: 0;">Please see the README.md for instructions on configuring an OAuth client ID and secret so that this Cloudflare OS instance can access Google APIs.</p>
    </div>
  </body>
</html>`;

const GOOGLE_LOGO_URL = `data:image/svg+xml,${encodeURIComponent(GOOGLE_LOGO_SVG)}`;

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
      if (!env.CLIENT_ID || !env.CLIENT_SECRET) {
        return new Response(NOT_CONFIGURED_HTML, {
          headers: {
            "Content-Type": "text/html; charset=utf-8"
          }
        });
      }

      let doId = path[0];
      let initiationNonce = path[1];
      let stub = ctx.exports.UserAccount.get(ctx.exports.UserAccount.idFromString(doId));
      let previewOAuth: PreviewOAuth;
      try {
        previewOAuth = new PreviewOAuth({
          callbackUri: getGoogleOAuthCallbackUri(env),
          env,
        });
      } catch (error) {
        return new Response(
          error instanceof Error ? error.message : "Google OAuth callback is not configured.",
          { status: 503 },
        );
      }
      const begun = await stub.beginOAuthFlow(initiationNonce, previewOAuth.redirectUri);
      if (begun === null) {
        return new Response(INVALID_LINK_HTML, {
          headers: { "Content-Type": "text/html; charset=utf-8" }
        });
      }

      let newUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      newUrl.searchParams.set("client_id", env.CLIENT_ID);
      newUrl.searchParams.set("redirect_uri", previewOAuth.redirectUri);
      newUrl.searchParams.set("response_type", "code");
      newUrl.searchParams.set("scope", begun.scopes.join(" "));
      newUrl.searchParams.set("access_type", "offline");
      newUrl.searchParams.set("prompt", "consent");
      // Add newly-requested scopes to any the user already granted, rather than replacing them.
      newUrl.searchParams.set("include_granted_scopes", "true");
      const encodedState = await previewOAuth.createAuthorizationState({
        userObjectId: doId,
        oauthNonce: begun.oauthNonce,
      });
      newUrl.searchParams.set("state", encodedState);

      return Response.redirect(newUrl.toString(), 302);
    } else if (relPath === "/pubsub" && req.method === "POST") {
      return handlePubSubPush(req, env, ctx.exports);
    } else if (relPath === "/chat/events" && req.method === "POST") {
      return handleChatAppEvent(req, env, ctx.exports);
    } else if (relPath === "/oauth") {
      // Completion redirect.

      let state = url.searchParams.get("state");
      if (!state) return new Response("Error: no 'state' provided", { status: 400 });

      let oauthState: PreviewOAuthState;
      try {
        const previewOAuth = new PreviewOAuth({
          callbackUri: getGoogleOAuthCallbackUri(env),
          env,
        });
        const result = await previewOAuth.handleCallback(url);
        if (result.kind === "relay") {
          return result.response;
        }
        oauthState = result.state;
      } catch (error) {
        const configurationError = error instanceof PreviewOAuthConfigurationError;
        return new Response(error instanceof Error ? error.message : "Invalid Google OAuth state", {
          status: configurationError ? 500 : 400,
        });
      }

      let userObjectId;
      try {
        userObjectId = ctx.exports.UserAccount.idFromString(oauthState.userObjectId);
      } catch {
        return new Response("Error: malformed state", { status: 400 });
      }
      let stub: DurableObjectStub<UserAccount> = ctx.exports.UserAccount.get(userObjectId);

      let error = url.searchParams.get("error");
      if (error) {
        if (!await stub.consumeOAuthNonce(oauthState.oauthNonce)) {
          return new Response(INVALID_LINK_HTML, {
            headers: { "Content-Type": "text/html; charset=utf-8" }
          });
        }
        return new Response("Google authorization was not completed.", { status: 400 });
      }

      let code = url.searchParams.get("code");
      if (!code) return new Response("Error: no 'code' provided", { status: 400 });

      let handoff = await stub.acceptAuthCode(code, oauthState.oauthNonce);
      if (!handoff) {
        return new Response(INVALID_LINK_HTML, {
          headers: { "Content-Type": "text/html; charset=utf-8" }
        });
      }
      return htmlResponse(connectHandoffPageHtml(handoff));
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
    let supported = supportedResources(chatAppConfigured(this.env));
    let requestedResources = authOnly
        ? []
        : requestedResourceUrlPatterns(options, supported) ?? supported.map(resource => resource.urlPattern);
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
    return supportedResources(chatAppConfigured(this.env));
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
      stripTypeModulePrefix(TYPES_CODE, GMAIL_TYPES_MODULE_PREFIX), getGoogleDocTypesCode(),
      getGoogleSheetsTypesCode(), getGoogleSlidesTypesCode(), CALENDAR_TYPES_CODE,
      BIGQUERY_TYPES_CODE, getDriveReadAgentTypesCode(), getDriveAgentTypesCode(), CHAT_TYPES_CODE,
      stripTypeModulePrefix(getGoogleTasksTypesCode(), TASK_LIST_TYPES_MODULE_PREFIX),
    ].join("\n");
  }
}

/**
 * A hook driver holding some of an account's hooks, which the account tells to drop them when it
 * is disconnected: Gmail's per mailbox, Chat's per space.
 */
export type HookDriverRef = { kind: "gmail" | "chat"; name: string };

/** What a reconnect flow obtains, held in escrow until commitReconnect() writes it live. */
type StagedGoogleCredentials = {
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
  #credentials = new Mutex();

  // The last mint that failed permanently — revoked credentials, or a scope an admin has blocked.
  #mintFailure: { error: Error; at: number } | undefined;

  // The `id` of the RestoreNotice the Workshop is being told of, so it is told once at a time.
  #restoring: string | undefined;

  // The Workshop being told these credentials expired, each notice until it ends, which telling it
  // of new or restored ones waits for, so that no expiry lands after them.
  #expiring = new Set<Promise<void>>();

  // Set while revoke() runs: the credentials it is revoking name no generation (see #credentialsId).
  #revoking = false;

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

  // Names the credentials installed now, or undefined while there are none, or while they are
  // being revoked. Every install names its credentials afresh, and revoking deletes the name with
  // everything else, so no load that started under earlier credentials can find the same name when
  // it finishes. Credentials installed before names existed are named on first use.
  #credentialsId(): string | undefined {
    let kv = this.ctx.storage.kv;
    if (this.#revoking || !kv.get<string>("refreshToken")) return undefined;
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
      this.ctx.storage.setAlarm(Date.now() + 3600 * 1000);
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
    let expiring: Promise<void>[] = [];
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

      if (flow.mode === "reconnect") {
        // The reconnect URL is a bearer capability, so the new grant is only staged until the
        // Workshop has confirmed the browser that finished the flow is the owner's (see
        // commitReconnect). Bound gadgets keep reading the current token meanwhile.
        let staged: StagedGoogleCredentials = {
          refreshToken: response.refreshToken, accessToken: response.accessToken,
          grantedScopes: response.grantedScopes, requestedResources: flow.requestedResources,
        };
        let stageId = stageCredentials(this.ctx.storage.kv, staged, Date.now());
        return { callback, mode: flow.mode, stageId };
      }

      this.ctx.storage.kv.put<string>("refreshToken", response.refreshToken);
      this.ctx.storage.kv.put<GoogleAccessToken>("accessToken", response.accessToken);
      this.ctx.storage.kv.put<string>("credentialsId", crypto.randomUUID());
      // These credentials are new, so any recorded permanent failure no longer applies
      this.#mintFailure = undefined;
      this.ctx.storage.kv.delete("credentialsDead");
      this.ctx.storage.kv.delete("restoreNotifyPending");
      clearCredentialExpiryLatch(this.ctx.storage.kv);
      expiring = [...this.#expiring];
      this.ctx.storage.kv.put<string[]>("grantedScopes", response.grantedScopes);
      mergeGrantedResources(this.ctx.storage.kv, flow.requestedResources);
      return { callback, mode: flow.mode, stageId: undefined };
    });
    // Awaited without the mutex, since the notice is an outbound RPC.
    await Promise.all(expiring);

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
    // Expiry notices already under way end before the reconnect, as do any begun while it awaits.
    await Promise.all(this.#expiring);
    let expiring: Promise<void>[] = [];
    await this.#credentials.run(async () => {
      let staged = commitStagedCredentials<StagedGoogleCredentials>(
          this.ctx.storage.kv, Date.now(), stageId);
      if (!staged) throw new Error("No reconnect is awaiting confirmation. Please try again.");
      this.ctx.storage.kv.put<string>("refreshToken", staged.refreshToken);
      this.ctx.storage.kv.put<GoogleAccessToken>("accessToken", staged.accessToken);
      this.ctx.storage.kv.put<string>("credentialsId", crypto.randomUUID());
      // These credentials are new, so any recorded permanent failure no longer applies
      this.#mintFailure = undefined;
      this.ctx.storage.kv.delete("credentialsDead");
      this.ctx.storage.kv.delete("restoreNotifyPending");
      clearCredentialExpiryLatch(this.ctx.storage.kv);
      expiring = [...this.#expiring];
      this.ctx.storage.kv.put<string[]>("grantedScopes", staged.grantedScopes);
      mergeGrantedResources(this.ctx.storage.kv, staged.requestedResources);
    });
    // Awaited without the mutex, since the notice is an outbound RPC.
    await Promise.all(expiring);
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
      let answers = await mapWithConcurrency(entries, DEFAULT_CONCURRENCY,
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
      let answers = await mapWithConcurrency(entries, DEFAULT_CONCURRENCY, ([subresource, file]) =>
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

  /** Current credential generation ID, or undefined when disconnected or being disconnected. */
  async getCredentialsId(): Promise<string | undefined> {
    if (!this.ctx.storage.kv.get<string>("refreshToken")) return undefined;
    return this.#credentialsId();
  }

  /**
   * getCredentialsId(), but undefined too once the account no longer grants `urlPattern`, from
   * Google refusing to refresh its credentials until a refresh succeeds, and while a disconnect
   * awaits Google. Asks Google nothing, so an admin's block holds here past its `retryAfter`.
   */
  async getGrantedCredentialsId(urlPattern: string): Promise<string | undefined> {
    let credentialsId = await this.getCredentialsId();
    if (this.#revoking || credentialsId === undefined ||
        this.ctx.storage.kv.get<CredentialsDead>("credentialsDead")?.credentialsId === credentialsId ||
        !grantedResourceUrlPatterns(this.#recordedGrant()).includes(urlPattern)) return undefined;
    return credentialsId;
  }

  /**
   * Whether Google refused for good to refresh the current credentials, as once their grant is
   * revoked; not while an admin blocks them, which may be lifted. Asks Google nothing.
   */
  async isGrantRevoked(): Promise<boolean> {
    let refusal = this.#refusal(this.#credentialsId());
    return refusal !== undefined && refusal.retryAfter === undefined;
  }

  /** Google's refusal to refresh the credentials `credentialsId`, until it may be asked again. */
  #refusal(credentialsId: string | undefined): CredentialsDead | undefined {
    let dead = this.ctx.storage.kv.get<CredentialsDead>("credentialsDead");
    return dead !== undefined && dead.credentialsId === credentialsId &&
      (dead.retryAfter === undefined || dead.retryAfter > Date.now()) ? dead : undefined;
  }

  /** Whether this account was disconnected; not while revoke() awaits Google, which may fail. */
  async isDisconnected(): Promise<boolean> {
    return !this.ctx.storage.kv.get<string>("refreshToken");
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
    let credBefore = this.#credentialsId();
    if (!credBefore || !this.ctx.storage.kv.get<string>("refreshToken")) {
      throw new Error(DISCONNECTED_ACCOUNT_MESSAGE);
    }
    let hasGrant = () => {
      let granted = grantedResourceUrlPatterns(this.#recordedGrant());
      return acceptedUrlPatterns.some(pattern => granted.includes(pattern));
    };
    if (!hasGrant()) {
      throw new Error(
        "This Google account has not granted access to the requested resource. Reconnect to grant it.",
      );
    }
    let token: GoogleAccessToken;
    try {
      token = await this.getAccessToken(opts);
    } catch (error) {
      throw sanitizeTokenRefreshError(error);
    }
    let credAfter = this.#credentialsId();
    if (!credAfter || credAfter !== credBefore) {
      throw new Error("Google account credentials changed while loading token.");
    }
    if (!hasGrant()) {
      throw new Error(
        "This Google account has not granted access to the requested resource. Reconnect to grant it.",
      );
    }
    return { token, credentialsId: credAfter };
  }

  /**
   * The Google account ID (`sub`) of the connected account, when it is connected and grants
   * `urlPattern`, unless Google refused to refresh its credentials for good (an admin's block only
   * until MINT_FAILURE_COOLDOWN_MS on, when Google is asked again); asked of Google once per
   * credential generation, within accountSubjectTimeoutMs(). Throws while a disconnect awaits
   * Google, which may fail, or if credentials rotated meanwhile.
   */
  async getGrantedAccountSubject(urlPattern: string): Promise<string | undefined> {
    if (this.#revoking) throw new Error("Google account is being disconnected.");
    let kv = this.ctx.storage.kv;
    if (!kv.get<string>("refreshToken")) return undefined;
    let credBefore = this.#credentialsId();
    let hasGrant = () => grantedResourceUrlPatterns(this.#recordedGrant()).includes(urlPattern);
    let isDead = () => this.#refusal(credBefore) !== undefined;
    if (!credBefore || !hasGrant()) return undefined;
    if (isDead()) {
      // Google is not asked again, so the Workshop is told again until it acknowledges.
      this.#notifyCredentialsDead();
      return undefined;
    }
    // Refused before, so Google is asked again, past the cached subject and token.
    let recover = kv.get<CredentialsDead>("credentialsDead")?.credentialsId === credBefore ? credBefore : undefined;
    let cached = kv.get<{ credentialsId: string; sub: string }>("accountSubject");
    let known = cached?.credentialsId === credBefore ? cached.sub : undefined;
    if (known !== undefined && recover === undefined && this.#tokenSatisfies(kv.get<GoogleAccessToken>("accessToken"))) {
      this.#retryRestoredNotice();
      return known;
    }
    let getToken = async (opts?: AccessTokenRequest) => {
      let recoverCredId = recover;
      recover = undefined;
      try {
        return (await this.#getAccessToken(opts, recoverCredId)).token;
      } catch (error) {
        throw sanitizeTokenRefreshError(error);
      }
    };
    let sub: string;
    try {
      let signal = AbortSignal.timeout(this.accountSubjectTimeoutMs());
      if (known !== undefined) {
        // Known already, so Google is asked only whether it still honours the grant, by a refresh,
        // once the token runs out.
        await untilAborted(getToken(), signal);
        sub = known;
      } else {
        ({ sub } = await getGoogleAccountProfile(getToken, { signal }));
      }
    } catch (error) {
      // Refused for good while being asked, as by a refresh Google turned down.
      if (isDead()) return undefined;
      throw error;
    }
    if (this.#credentialsId() !== credBefore) {
      throw new Error("Google account credentials changed while checking account identity.");
    }
    // As when a refresh meanwhile was turned down, though this answered with a token held already.
    if (isDead()) return undefined;
    if (known === undefined) kv.put("accountSubject", { credentialsId: credBefore, sub });
    return hasGrant() ? sub : undefined;
  }

  /** How long getGrantedAccountSubject() waits for Google. */
  protected accountSubjectTimeoutMs(): number {
    return ACCOUNT_SUBJECT_TIMEOUT_MS;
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
    return this.#getAccessToken(opts);
  }

  /**
   * getAccessToken(), minting a token whatever is cached while Google's refusal of
   * `recoverCredId` stays recorded, so that of callers recovering from it together only the first
   * asks Google again (see getGrantedAccountSubject()).
   */
  async #getAccessToken(opts?: AccessTokenRequest, recoverCredId?: string): Promise<GoogleAccessToken> {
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
    let recovering = () => recoverCredId !== undefined &&
        this.ctx.storage.kv.get<CredentialsDead>("credentialsDead")?.credentialsId === recoverCredId;
    let cached = this.ctx.storage.kv.get<GoogleAccessToken>("accessToken");
    if (!recovering() && this.#tokenSatisfies(cached, opts)) {
      this.#retryRestoredNotice();
      return cached;
    }

    // Serialized so a burst of concurrent 401s collapses into one token exchange. The re-check
    // inside the lock is what does the collapsing — the lock alone would just queue the mints.
    return this.#credentials.run(async () => {
      let fresh = this.ctx.storage.kv.get<GoogleAccessToken>("accessToken");
      if (!recovering() && this.#tokenSatisfies(fresh, opts)) {
        this.#retryRestoredNotice();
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
      let credBefore = this.#credentialsId();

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
        // Kept for getGrantedAccountSubject(), which an eviction must not make forget it.
        if (credBefore && this.#credentialsId() === credBefore) {
          // An admin may lift a block without a reconnect, so it is asked about again.
          this.ctx.storage.kv.put<CredentialsDead>("credentialsDead", {
            credentialsId: credBefore,
            ...(result.reason === "policyBlocked" ? { retryAfter: Date.now() + MINT_FAILURE_COOLDOWN_MS } : {}),
          });
          this.ctx.storage.kv.delete("restoreNotifyPending");
        }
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

      // As when an admin lifts a policy block without a reconnect, which the Workshop is told of.
      let restored = credBefore !== undefined && this.#credentialsId() === credBefore &&
          this.ctx.storage.kv.get<CredentialsDead>("credentialsDead")?.credentialsId === credBefore
        ? credBefore : undefined;
      this.ctx.storage.kv.put<GoogleAccessToken>("accessToken", result.token);
      this.ctx.storage.kv.delete("credentialsDead");
      this.#mintFailure = undefined;
      if (restored !== undefined) {
        // A later refusal is told afresh.
        clearCredentialExpiryLatch(this.ctx.storage.kv);
        // Kept until the Workshop acknowledges it, to be told again by a later call.
        let notice: RestoreNotice = { credentialsId: restored, id: crypto.randomUUID() };
        this.ctx.storage.kv.put<RestoreNotice>("restoreNotifyPending", notice);
        this.#notifyCredentialsRestored(notice.id);
      } else {
        this.#retryRestoredNotice();
      }
      return result.token;
    });
  }

  // Tell the workshop the credentials are permanently dead so the UI prompts a reconnect instead of
  // every call failing opaquely: once acknowledged, until new or restored credentials re-arm it.
  // Fire and forget; it never throws, so a notification failure can't mask the error.
  #notifyCredentialsDead(): void {
    let kv = this.ctx.storage.kv;
    let callback = kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
    let expiring: Promise<void> = notifyCredentialsExpiredOnce(kv, callback, "google").finally(() => {
      this.#expiring.delete(expiring);
    });
    this.#expiring.add(expiring);
  }

  #notifyCredentialsRestored(id: string): void {
    if (this.#restoring === id) return;
    let kv = this.ctx.storage.kv;
    let callback = kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
    if (!callback) {
      kv.delete("restoreNotifyPending");
      return;
    }
    this.#restoring = id;
    let expiring = [...this.#expiring];
    (async () => {
      // After the expiry notices under way, which would otherwise land after it.
      await Promise.all(expiring);
      if (kv.get<RestoreNotice>("restoreNotifyPending")?.id !== id) return;
      await callback.credentialsRestored();
      // Kept if a later restoration replaced it meanwhile, to be told in its turn.
      if (kv.get<RestoreNotice>("restoreNotifyPending")?.id === id) kv.delete("restoreNotifyPending");
    })().catch(notifyErr => {
      logger.warn("failed to notify credential restoration", {
        event: "credentials.restored.notify.failed", error: notifyErr,
      });
    }).finally(() => {
      if (this.#restoring === id) this.#restoring = undefined;
    });
  }

  // Tell the Workshop again of a restoration of the current credentials it has not acknowledged.
  #retryRestoredNotice(): void {
    let pending = this.ctx.storage.kv.get<RestoreNotice>("restoreNotifyPending");
    if (pending && pending.credentialsId === this.#credentialsId()) this.#notifyCredentialsRestored(pending.id);
  }

  async alarm(_alarmInfo?: AlarmInvocationInfo): Promise<void> {
    await this.#credentials.run(async () => {
      if (shouldDeleteCredentialsOnAlarm(this.ctx.storage.kv)) await this.#forget();
    });
  }

  async revoke(): Promise<void> {
    await this.#credentials.run(async () => {
      // From the start, since Google may revoke them before it answers.
      this.#revoking = true;
      try {
        let refreshToken = this.ctx.storage.kv.get<string>("refreshToken");
        if (refreshToken) {
          await revokeGoogleToken(refreshToken, AbortSignal.timeout(TOKEN_REVOKE_TIMEOUT_MS));
        }
        this.ctx.storage.deleteAlarm();
        await this.#forget();
      } finally {
        this.#revoking = false;
      }
    });
  }

  /**
   * Deletes the credentials, at once so that nothing acts on them while hooks are dropped, nor
   * after an eviction meanwhile; then everything else, once the account's hooks are dropped.
   */
  async #forget(): Promise<void> {
    for (const key of ["refreshToken", "accessToken", "credentialsId", "accountSubject", "credentialsDead", "restoreNotifyPending"]) {
      this.ctx.storage.kv.delete(key);
    }
    await this.#forgetHooks();
    this.ctx.storage.deleteAll();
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
  async describe(): Promise<AccountDescription> {
    let id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    let obj = this.ctx.exports.UserAccount.get(id);
    let tokenPromise = obj.getAccessToken();
    let grantedResourcesPromise = obj.getGrantedResourceUrlPatterns();
    let token = await tokenPromise;
    let description = await getGoogleAccountDescription(token.token);

    // A private grant is the gatekeeper's own business, never a resource the Workshop can bind.
    description.grantedResourceUrlPatterns =
      (await grantedResourcesPromise).filter(pattern => !isPrivateGrant(pattern));
    description.grantedResourceTypeIds = getGrantedResourceTypeIds(description, await this.getSupportedResources());
    return description;
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    // Contract is Promise<string | null>: never throw. The access token fetch can throw if the
    // (possibly transient sign-in) grant has been cleaned up, and the userinfo call can throw on a
    // non-2xx response — treat any failure as "no email available".
    try {
      let id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
      let obj = this.ctx.exports.UserAccount.get(id);
      let token = await obj.getAccessToken();
      if (!token) return null;
      return await getGoogleVerifiedEmail(token.token);
    } catch {
      return null;
    }
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return supportedResources(chatAppConfigured(this.env));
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
      case "chatAppSpace": {
        if (!chatAppConfigured(this.env)) {
          throw new Error("The Cloudflare OS Chat app is not configured on this deployment.");
        }
        // Refuses an account that is disconnected or has not granted this connection.
        await this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(userObjectId))
          .getGrantedCredentialSnapshot([resource.urlPattern]);
        let props: GoogleChatGatekeeperImplProps = {
          userObjectId, spaceId: target.spaceId, app: {
            displayName: target.displayName,
            ...(target.allowedAskers !== undefined ? { allowedAskers: target.allowedAskers } : {}),
            ...(target.listenAll ? { listenAll: true } : {}),
          },
        };
        return { class: this.ctx.exports.GoogleChatGatekeeperImpl({ props }), resource };
      }
      case "tasksAccount":
      case "taskList": {
        let account = this.ctx.exports.UserAccount.get(
          this.ctx.exports.UserAccount.idFromString(userObjectId),
        );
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
    let account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId),
    );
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
    let account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
    return {
      getToken: async (opts?: AccessTokenRequest) => await account.getAccessToken(opts),
      holds: async (grant: string) => (await account.getGrantedResourceUrlPatterns()).includes(grant),
      getTasksSnapshot: async (opts?: AccessTokenRequest) =>
        await account.getGrantedCredentialSnapshot(
          [GOOGLE_TASKS_RESOURCE.urlPattern, GOOGLE_TASK_LIST_RESOURCE.urlPattern],
          opts,
        ),
      getChatAppToken: async (opts?: AccessTokenRequest) =>
        (await account.getGrantedCredentialSnapshot([GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern], opts)).token,
      getChatAppCredentialsId: async () => await account.getGrantedCredentialsId(GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern),
      getCredentialsId: async () => await account.getCredentialsId(),
    };
  }

  async startResourceConfigurator(
      resourceUrlPattern: string): Promise<ResourceConfiguratorFrame> {
    resourceUrlPattern = resourceTypeUrlPattern(await this.getSupportedResources(), resourceUrlPattern);
    let { getToken, holds, getTasksSnapshot, getChatAppToken, getChatAppCredentialsId, getCredentialsId } =
      this.#configuratorAccess();

    if (resourceUrlPattern === BIGQUERY_RESOURCE.urlPattern) {
      return {
        iframeHtml: BIGQUERY_CONFIGURATOR_HTML,
        ui: new RpcStub(new BigQueryConfiguratorUI(getToken)),
      };
    }

    if (resourceUrlPattern === GMAIL_RESOURCE.urlPattern) {
      return {
        iframeHtml: GMAIL_CONFIGURATOR_HTML,
        ui: new RpcStub(new GmailConfiguratorUI()),
      };
    }

    if (resourceUrlPattern === GOOGLE_GROUP_RESOURCE.urlPattern) {
      return {
        iframeHtml: GOOGLE_GROUP_CONFIGURATOR_HTML,
        ui: new RpcStub(new GoogleGroupConfiguratorUI(getToken, holds)),
      };
    }

    if (resourceUrlPattern === GOOGLE_CALENDAR_RESOURCE.urlPattern) {
      return {
        iframeHtml: CALENDAR_CONFIGURATOR_HTML,
        ui: new RpcStub(new CalendarConfiguratorUI(getToken)),
      };
    }

    if (resourceUrlPattern === GOOGLE_CHAT_RESOURCE.urlPattern) {
      return {
        iframeHtml: CHAT_ACCOUNT_CONFIGURATOR_HTML,
        ui: new RpcStub(new ChatAccountConfiguratorUI()),
      };
    }

    if (resourceUrlPattern === GOOGLE_CHAT_SPACE_RESOURCE.urlPattern) {
      return {
        iframeHtml: CHAT_SPACE_CONFIGURATOR_HTML,
        ui: new RpcStub(new ChatSpaceConfiguratorUI(getToken)),
      };
    }

    if (resourceUrlPattern === GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern) {
      return {
        iframeHtml: CHAT_APP_SPACE_CONFIGURATOR_HTML,
        ui: new RpcStub(new ChatAppSpaceConfiguratorUI(
          getChatAppToken, signal => chatAppTokens(this.env, signal), getChatAppCredentialsId,
          chatHooksConfigured(this.env))),
      };
    }

    if (resourceUrlPattern === GOOGLE_CHAT_THREAD_RESOURCE.urlPattern) {
      return {
        iframeHtml: CHAT_THREAD_CONFIGURATOR_HTML,
        ui: new RpcStub(new ChatThreadConfiguratorUI()),
      };
    }

    if (
      resourceUrlPattern === GOOGLE_TASKS_RESOURCE.urlPattern ||
      resourceUrlPattern === GOOGLE_TASK_LIST_RESOURCE.urlPattern
    ) {
      return {
        iframeHtml: TASKS_CONFIGURATOR_HTML,
        ui: new RpcStub(new TasksConfiguratorUI(getTasksSnapshot, getCredentialsId)),
      };
    }

    // One picker for the whole account and every type grouped with it: a folder, a file, or a Docs,
    // Sheets or Slides file.
    let groupedWith = (await this.getSupportedResources())
      .find(resource => resource.urlPattern === resourceUrlPattern)?.groupedWith;
    if (resourceUrlPattern === GOOGLE_DRIVE_RESOURCE.urlPattern ||
        groupedWith === GOOGLE_DRIVE_RESOURCE.id) {
      return {
        iframeHtml: DRIVE_CONFIGURATOR_HTML,
        ui: new RpcStub(
          new DriveConfiguratorUI(getToken, holds, driveAccessCap(this.env) === "write")),
      };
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
    let id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    let obj = this.ctx.exports.UserAccount.get(id);
    await obj.revoke();
  }

  async reconnect(): Promise<{url: string}> {
    let id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    let obj = this.ctx.exports.UserAccount.get(id);
    let initiationNonce = generateNonce();
    let requestable = await obj.getRequestableResourceUrlPatterns();
    await obj.prepareReconnect(initiationNonce, requestable);
    return { url: `${getBaseUrl(this.env)}/${this.ctx.props.userObjectId}/${initiationNonce}` };
  }

  async commitReconnect(stageId: string): Promise<void> {
    let id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    await this.ctx.exports.UserAccount.get(id).commitReconnect(stageId);
  }

  async ensureResources(resourceUrlPatterns: string[]): Promise<{url?: string}> {
    let supported = await this.getSupportedResources();
    resourceUrlPatterns = resourceUrlPatterns.map(value => isPrivateGrant(value) ? value : resourceTypeUrlPattern(supported, value));
    let id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    let obj = this.ctx.exports.UserAccount.get(id);
    let granted = new Set(await obj.getGrantedResourceUrlPatterns());
    if (resourceUrlPatterns.every(pattern => granted.has(pattern))) {
      return {};
    }

    // Union the recorded intent, not the covered subset: a resource whose scope requirements grew
    // is missing from `granted`, and asking only for what this call requested would drop it.
    let requestable = await obj.getRequestableResourceUrlPatterns();
    let unionPatterns = [...new Set([...requestable, ...resourceUrlPatterns])];
    let initiationNonce = generateNonce();
    await obj.prepareReconnect(initiationNonce, unionPatterns);
    return { url: `${getBaseUrl(this.env)}/${this.ctx.props.userObjectId}/${initiationNonce}` };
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
// Google spans several strategies (see each gatekeeper's observer methods):
//   - Gmail Mailbox — strategy A (private-only), kernel-checked: every read reports its owner's
//     account as a `gmail/user/<sub>` subresource, which checkSubresourceAccess grants only to that
//     same Google account. addObserver still always throws, for reads made before they reported it.
//   - Google Group — strategy B (ACL check, single unit), kernel-checked: every read reports the
//     group as `gmail/group/<groupId>`, which checkSubresourceAccess grants only to an account that
//     is a direct member of it, as Cloud Identity answers that account's own token (see
//     hasGoogleGroupMembership).
//   - Google Doc, Sheets and Slides — strategy B (ACL check, single unit), kernel-checked: every
//     read reports the bound file as `docs/document/<documentId>`,
//     `sheets/spreadsheet/<spreadsheetId>` or `slides/presentation/<presentationId>`, which
//     checkSubresourceAccess checks by opening it in that API, as hasDocAccess,
//     hasSpreadsheetAccess and hasPresentationAccess do without reusing answers for addObserver,
//     which still checks the bound file for reads made before they reported it.
//   - Google Drive — strategy C by file, kernel-checked: reads report each file whose metadata they
//     return as `drive/file/<fileId>`, each file whose PDF text or bytes they return as
//     `drive/content/<fileId>`, each folder they list as `drive/folder/<folderId>`, and each native
//     file whose content they read as Docs, Sheets or Slides names it. checkSubresourceAccess
//     checks a file, its content or a folder as verifyDriveObservations does (a Drive grant, then
//     the file visible, downloadable or the folder listable), which addObserver still uses, asking
//     Drive every time, for the bound folder or file and the units recorded before reads reported
//     them.
//   - Google Calendar — strategy B reporting subresources: every read reports the calendar at the
//     detail it showed (`calendar` with details a reader may not see, `events` with what every
//     reader sees, plus each event whose details those are) or the free/busy it returned, checked
//     by checkSubresourceAccess for a writer's or a reader's role, the connected account's for
//     whether each such event now hides details from readers, or Google answering free/busy.
//     addObserver() still asks hasCalendarReaderAccess for the bound calendar, or
//     hasCalendarWriterAccess on a binding made before reads reported subresources, neither
//     reusing answers. hasCalendarFreeBusyAccess covers the calendars availability queries
//     recorded before they reported them. The observer's UserAccount answers all of them but the
//     events.
//   - BigQuery — strategy C by dataset, kernel-checked: reads report each dataset whose data they
//     reveal as a `bigquery/project/<projectId>/dataset/<datasetId>` subresource, checked by
//     checkSubresourceAccess like Calendar's. hasDatasetAccess answers, without reusing answers,
//     whether the observer's own token has IAM access to a dataset (see hasBigQueryDatasetAccess),
//     for the datasets addObserver still guards from before reads reported them.
//   - Google Chat — strategies A/B, kernel-checked: reads report each conversation they read as a
//     `chat/space/<spaceId>` subresource, its member list as `chat/spaceMembers/<spaceId>`, and on
//     an account binding the account as `chat/user/<sub>`, which checkSubresourceAccess checks as
//     hasChatSpaceAccess does, or grants only to that same Google account. addObserver still
//     refuses an account binding and checks a conversation or thread binding's conversation through
//     hasChatSpaceAccess, for reads made before they reported subresources.
// The overseer only ever hands this verifier back to a Google gatekeeper, which may therefore trust
// the boolean results. Creation uses it too: getUserObjectId names the account a user approved a
// pending creation into, and applyCreation() creates the file through that account.

type GoogleVerifierProps = {
  userObjectId: string;
};

// Extract the HTTP status from the ad-hoc Error messages thrown by the Google API helpers
// (which embed it as `: <status> ` or `[http=<status>]`). Returns undefined if not found.
function httpStatusFromError(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  let m = error.message.match(/\[http=(\d{3})\]/) ?? error.message.match(/:\s(\d{3})(?:\s|$)/);
  return m ? Number(m[1]) : undefined;
}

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
    let status = httpStatusFromError(error);
    if (error instanceof GoogleApiError &&
        (status === 404 ||
          (status === 403 && error.providerErrorRead && error.providerReasons.length === 0))) {
      return false;
    }
    throw error;
  }
}

/**
 * The non-standard methods the Google gatekeepers call on their own verifier (see addObserver). Not
 * part of the generic GatekeeperUserVerifier contract.
 *
 * Declared in its own module so that a gatekeeper living outside this file (Chat) can name it
 * without importing the module that implements it; re-exported here because this is where callers
 * have always found it.
 */
export type { GoogleVerifierApi } from "./google-verifier-types";

@validateRpc()
export class GoogleVerifier extends WorkerEntrypoint<Env, GoogleVerifierProps>
    implements GoogleVerifierApi {
  // What the verifier throws reaches whoever is being admitted and the logs, so a failed refresh of
  // this account's credentials reports Google's error code, never its prose.
  async #getToken(opts?: AccessTokenRequest): Promise<string> {
    let account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
    try {
      return (await account.getAccessToken(opts)).token;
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
    let account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
    return await account.checkSubresourceAccess(subresources);
  }

  async hasDatasetAccess(projectId: string, datasetId: string): Promise<boolean> {
    return hasBigQueryDatasetAccess(new BigQueryApi(opts => this.#getToken(opts)), { projectId, datasetId });
  }

  async hasChatSpaceAccess(spaceName: string, options: { members?: boolean } = {}): Promise<boolean> {
    let api = new ChatApi(opts => this.#getToken(opts));
    return await hasChatAccess(api, spaceName, false) &&
      (!options.members || await hasChatAccess(api, spaceName, true));
  }

  async verifyDriveObservations(
    observations: DriveObservation[],
  ): Promise<ObserverBatchResult> {
    let account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
    let granted = await account.getGrantedResourceUrlPatterns();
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

@validateRpc()
class RpcCursor<Entry> extends RpcTarget implements Cursor<Entry> {
  #pager: Pager<Entry>;
  #owned: Disposable | undefined;

  /**
   * `owned` is disposed with this cursor. A cursor authorizes every page it discloses, so it needs
   * an approval-queue stub that lives as long as it does rather than its session's, which the
   * cursor's owner may dispose first.
   *
   * Optional because a Gmail cursor has nothing to outlive: that session never disposes its own
   * stub (see the TODO on GmailSessionImpl).
   */
  constructor(pager: Pager<Entry>, owned?: Disposable) {
    super();
    this.#pager = pager;
    this.#owned = owned;
  }

  [Symbol.dispose](): void {
    this.#owned?.[Symbol.dispose]();
  }

  // `next()` takes no arguments, so there is no argument surface to validate.
  @skipRpcValidation()
  next(): Promise<Entry[] | null> {
    return this.#pager.next();
  }
}

// =======================================================================================
// Google Calendar Gatekeeper
// =======================================================================================

type GoogleCalendarActionBase = {
  calendarId: string;
  submittedAt: number;
  sendUpdates: CalendarSendUpdates;
}

type GoogleCalendarCreateAction = GoogleCalendarActionBase & {
  type: "createEvent";
  event: CalendarEventDraft;
}

type GoogleCalendarUpdateAction = GoogleCalendarActionBase & {
  type: "updateEvent";
  eventId: string;
  patch: CalendarEventPatch;
  /**
   * The verdict it was submitted with. One judged auto-approvable is judged again against the
   * live event when it applies, since guests may have been added in Google meanwhile. Absent on
   * actions stored before verdicts were recorded, which were never auto-approvable.
   */
  autoApprovable?: boolean;
  /**
   * Whether it was submitted as an invitation (`calendar-invitations`) rather than a change to an
   * event nobody else is on. One judged auto-approvable must keep its kind when judged again, since
   * the user may trust one kind and not the other. Absent on actions stored before invitations
   * could be auto-approved, which were never invitations when auto-approvable.
   */
  invitation?: boolean;
}

type GoogleCalendarAction = GoogleCalendarCreateAction | GoogleCalendarUpdateAction;

type GoogleCalendarRevertInfo =
  | {
      type: "createdEvent";
      calendarId: string;
      eventId: string;
      sendUpdates: CalendarSendUpdates;
    }
  | {
      type: "updatedEvent";
      calendarId: string;
      eventId: string;
      // Prior values of exactly the fields that were changed, so the edit can be patched back.
      previous: CalendarEventPatch;
      sendUpdates: CalendarSendUpdates;
    };

export type GoogleCalendarGatekeeperImplProps = {
  userObjectId: string;
  calendarId: string;
  availabilityMode: CalendarAvailabilityMode;
  /**
   * Set when the user kept this connection to reading: it creates and changes no events, whatever
   * the account's role. Absent where it changes events the account can edit.
   */
  readOnly?: true;
  /**
   * Set on every binding made since each read reported what it showed, which addObserver() then
   * need not cover beyond describe(). Absent on older bindings, whose earlier reads may have shown
   * private event details unreported.
   */
  reportsSubresources?: true;
}

function pendingCalendarEventFromDraft(
  id: number,
  action: GoogleCalendarCreateAction,
  opts: CalendarListEventsOptions,
): CalendarEvent {
  return {
    id: `pending:create:${id}`,
    title: action.event.title,
    start: action.event.start,
    end: action.event.end,
    status: "confirmed",
    ...(action.event.location ? {location: action.event.location} : {}),
    ...(opts.includeDescriptions && action.event.description ? {description: action.event.description} : {}),
    ...(action.event.attendees ? {attendees: action.event.attendees} : {}),
    ...(action.event.transparency ? {transparency: action.event.transparency} : {}),
    ...(action.event.visibility ? {visibility: action.event.visibility} : {}),
    ...(action.event.colorId ? {colorId: action.event.colorId} : {}),
    pending: true,
  };
}

// Apply a pending updateEvent's patch onto a fetched event in place, so listEvents() reflects the
// edit before it's approved.
function applyCalendarPatchToEvent(
  event: CalendarEvent,
  patch: CalendarEventPatch,
  opts: Pick<CalendarListEventsOptions, "includeDescriptions">,
): void {
  if (patch.title !== undefined) event.title = patch.title;
  if (patch.start !== undefined) event.start = patch.start;
  if (patch.end !== undefined) event.end = patch.end;
  if (patch.location !== undefined) event.location = patch.location;
  if (patch.transparency !== undefined) event.transparency = patch.transparency;
  if (patch.visibility !== undefined) event.visibility = patch.visibility;
  if (patch.colorId !== undefined) event.colorId = patch.colorId ?? undefined;
  if (patch.description !== undefined && opts.includeDescriptions) {
    event.description = patch.description;
  }
  if (patch.attendees !== undefined) {
    event.attendees = patch.attendees;
  }
}

// Build the undo patch for an updateEvent.
function priorCalendarPatch(oldEvent: CalendarEvent, patch: CalendarEventPatch): CalendarEventPatch {
  let previous: CalendarEventPatch = {};
  if (patch.title !== undefined) previous.title = oldEvent.title;
  if (patch.start !== undefined) previous.start = oldEvent.start;
  if (patch.end !== undefined) previous.end = oldEvent.end;
  if (patch.location !== undefined) previous.location = oldEvent.location ?? "";
  if (patch.description !== undefined) previous.description = oldEvent.description ?? "";
  if (patch.transparency !== undefined) previous.transparency = oldEvent.transparency ?? "opaque";
  if (patch.visibility !== undefined) previous.visibility = oldEvent.visibility ?? "default";
  if (patch.colorId !== undefined) previous.colorId = oldEvent.colorId ?? null;
  if (patch.attendees !== undefined) {
    previous.attendees = (oldEvent.attendees ?? []).map(a => ({
      email: a.email,
      ...(a.displayName ? {displayName: a.displayName} : {}),
      ...(a.optional ? {optional: a.optional} : {}),
    }));
  }
  return previous;
}

function applyPendingCalendarActions(
  events: CalendarEvent[],
  pending: {id: number, action: GoogleCalendarAction}[],
  opts: CalendarListEventsOptions,
): CalendarEvent[] {
  let byId = new Map(events.map(event => [event.id, {...event}]));
  let added: CalendarEvent[] = [];

  for (let {id, action} of pending) {
    if (action.type === "createEvent") {
      let event = pendingCalendarEventFromDraft(id, action, opts);
      if (calendarEventOverlaps(event, opts.timeMin, opts.timeMax)) added.push(event);
    } else if (action.type === "updateEvent") {
      let existing = byId.get(action.eventId);
      if (existing) {
        applyCalendarPatchToEvent(existing, action.patch, opts);
        existing.pending = true;
        if (!calendarEventOverlaps(existing, opts.timeMin, opts.timeMax)) {
          byId.delete(action.eventId);
        }
      }
    } else {
      const _exhaustive: never = action;
      void _exhaustive;
    }
  }

  return [...byId.values(), ...added]
      .toSorted((a, b) => calendarEventSortKey(a) - calendarEventSortKey(b));
}

// The event as it will be once this binding's pending updates to it apply, so a change queued
// behind one that adds guests is judged as reaching them.
function simulatedCalendarEvent(
  event: LiveCalendarEvent,
  pending: {id: number, action: GoogleCalendarAction}[],
): LiveCalendarEvent {
  let simulated = {...event};
  for (let {action} of pending) {
    if (action.type === "updateEvent" && action.eventId === event.id) {
      applyCalendarPatchToEvent(simulated, action.patch, {includeDescriptions: true});
    }
  }
  return simulated;
}

function validateEventTimes(start: CalendarTime, end: CalendarTime): void {
  if (start.kind !== end.kind) {
    throw new Error("Event start and end must both be all-day (date) or both be timed (dateTime).");
  }
  let startMs = start.kind === "date" ? Date.parse(start.date) : start.dateTime.valueOf();
  let endMs = end.kind === "date" ? Date.parse(end.date) : end.dateTime.valueOf();
  if (!(endMs > startMs)) throw new Error("Event end must be after start.");
}

// A colour must be one of Google's event palette IDs, or null to reset it. An event with a custom
// label has no palette ID to read back, so a colour change to it could not be undone.
function validateColorId(colorId: unknown, current?: LiveCalendarEvent): void {
  if (current?.eventLabelId) {
    throw new Error("This event has a custom Google Calendar label, which colorId cannot change.");
  }
  if (colorId !== null && (typeof colorId !== "string" || !/^(?:[1-9]|1[01])$/.test(colorId))) {
    throw new Error('colorId must be "1" to "11", or null to reset it.');
  }
}

function summarizePeople(people: string[]): string {
  if (people.length <= 5) return people.join(", ");
  return `${people.slice(0, 5).join(", ")}, and ${people.length - 5} more`;
}

// What Calendar reports as subresources, each something a read returned from Google: a calendar's
// metadata and events, and a calendar's free/busy information (`calendar/freeBusy/<calendarId>`),
// which Google shares separately from, and more widely than, its events ("See only free/busy").
// Metadata, which every reader is shown in each events listing too, reports
// `calendar/events/<calendarId>`. Events report what every reader is sure to see of them (see
// eventsReadSubresources), and the details of an event Gmail added `calendar/owner/<calendarId>`.
const CALENDAR_SUBRESOURCE_NAMESPACE = "calendar";
const CALENDAR_FRAGMENT = "calendar";
const EVENTS_FRAGMENT = "events";
const EVENT_FRAGMENT = "event";
const FREE_BUSY_FRAGMENT = "freeBusy";
const OWNER_FRAGMENT = "owner";

/** What a read may have shown of a calendar: what any reader sees, more, or what only its owner may. */
type CalendarDetail = "private" | "events" | "owner";

/** The subresource ID of a calendar's metadata and events, as shown at `detail`. */
function calendarSubresourceId(calendarId: string, detail: CalendarDetail): string {
  return formatSubresourceId({
    namespace: CALENDAR_SUBRESOURCE_NAMESPACE,
    fragments: [{
      name: detail === "private" ? CALENDAR_FRAGMENT
        : detail === "owner" ? OWNER_FRAGMENT : EVENTS_FRAGMENT,
      id: calendarId,
    }],
  });
}

// The most code units of subresource IDs the Workshop takes of one observation.
const MAX_SUBRESOURCES_LENGTH = 500_000;

/**
 * What a read showing events reports, each with what every reader is sure to see of it as it was
 * read. A private event's time, as Google showed it to a role without private access, needs only
 * a reader's role, as does an event Google shows every reader, which also reports
 * `calendar/events/<calendarId>/event/<eventId>`, since Google hides it again once it is made
 * private: verifyObserverAccess asks the connected account whether it still shows it (or,
 * deleted, shows it to nobody). Anything else needs what a private event's details do.
 */
function eventsReadSubresources(calendarId: string, shown: Iterable<[string, EventSharing]>): string[] {
  let shared: string[] = [];
  let hidden = false;
  for (let [eventId, sharing] of shown) {
    if (sharing === "owner") return [calendarSubresourceId(calendarId, "owner")];
    if (sharing === "private") hidden = true;
    if (sharing === "readers") {
      shared.push(formatSubresourceId({
        namespace: CALENDAR_SUBRESOURCE_NAMESPACE,
        fragments: [{name: EVENTS_FRAGMENT, id: calendarId}, {name: EVENT_FRAGMENT, id: eventId}],
      }));
    }
  }
  if (hidden) return [calendarSubresourceId(calendarId, "private")];
  let reported = [calendarSubresourceId(calendarId, "events"), ...shared];
  // More than the Workshop takes of one read (see ObservationDescription.subresources). Refused
  // rather than reported as the calendar, which would keep readers out for good.
  if (reported.reduce((length, id) => length + id.length, 0) > MAX_SUBRESOURCES_LENGTH) {
    throw new Error("Too many events in the requested window. Narrow timeMin/timeMax and try again.");
  }
  return reported;
}

/** The subresource ID of a calendar's free/busy information. */
function freeBusySubresourceId(calendarId: string): string {
  return formatSubresourceId({
    namespace: CALENDAR_SUBRESOURCE_NAMESPACE,
    fragments: [{name: FREE_BUSY_FRAGMENT, id: calendarId}],
  });
}

/** What a Calendar subresource names, and which kind it is. Throws for any other ID. */
function parseCalendarSubresource(subresource: string):
    | {kind: "calendar" | "events" | "owner" | "freeBusy", calendarId: string}
    | {kind: "event", calendarId: string, eventId: string} {
  let {namespace, fragments} = parseSubresourceId(subresource);
  if (namespace === CALENDAR_SUBRESOURCE_NAMESPACE && fragments.length === 1) {
    let [{name, id}] = fragments;
    if (name === CALENDAR_FRAGMENT) return {kind: "calendar", calendarId: id};
    if (name === EVENTS_FRAGMENT) return {kind: "events", calendarId: id};
    if (name === FREE_BUSY_FRAGMENT) return {kind: "freeBusy", calendarId: id};
    if (name === OWNER_FRAGMENT) return {kind: "owner", calendarId: id};
  }
  if (namespace === CALENDAR_SUBRESOURCE_NAMESPACE && fragments.length === 2) {
    let [calendar, event] = fragments;
    if (calendar.name === EVENTS_FRAGMENT && event.name === EVENT_FRAGMENT) {
      return {kind: "event", calendarId: calendar.id, eventId: event.id};
    }
  }
  throw new Error("Not a Google Calendar subresource.");
}

export class GoogleCalendarGatekeeperImpl
    extends DurableObject<Env, GoogleCalendarGatekeeperImplProps>
    implements Gatekeeper<GoogleCalendarReader | GoogleCalendarSession> {
  #tokens = new AccessTokenCache(opts => {
    let stub: DurableObjectStub<UserAccount> = this.ctx.exports.UserAccount.get(
        this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
    return stub.getAccessToken(opts);
  });

  // Revert data for already-applied actions, keyed by action id. The overseer no longer round-trips
  // revert info through applyAction()/revertAction(), so we persist it in our own storage.
  #revertKey(actionId: number): string {
    return `revert:info:${actionId}`;
  }

  async #getAccessToken(opts?: AccessTokenRequest): Promise<string> {
    return this.#tokens.get(opts);
  }

  async describe(): Promise<ResourceDescription> {
    let api = new GoogleCalendarApi(opts => this.#getAccessToken(opts));
    let calendar = await api.getCalendar(this.ctx.props.calendarId);
    let availability = this.ctx.props.availabilityMode === "allVisible"
        ? " Availability lookup covers all calendars visible to the account."
        : " Availability lookup is limited to this calendar.";
    let readOnly = this.ctx.props.readOnly ? " This connection can only read the calendar."
        : hasCalendarWriteRole(calendar) ? "" : " The account can only read this calendar.";
    return {
      url: `https://calendar.google.com/calendar/u/0/r?cid=${encodeURIComponent(this.ctx.props.calendarId)}`,
      title: `Calendar: ${calendar.summary}`,
      snippet: `Google Calendar: ${calendar.summary}.${readOnly}${availability}`,
      suggestedBindingName: "GOOGLE_CALENDAR",
      tsType: this.ctx.props.readOnly ? "GoogleCalendarReader" : "GoogleCalendarSession",
      ...(this.ctx.props.readOnly ? {} : { hasActionCard: true as const }),
    };
  }

  async renderActionCard(actionId: number, _description: ActionDescription): Promise<string | null> {
    if (this.ctx.props.readOnly) return null;
    const action = new PendingActionStore<GoogleCalendarAction>(this.ctx.storage.kv).get(actionId);
    if (!action) return null;
    switch (action.type) {
      case "createEvent":
        return renderCalendarCreateCard(action.event, action.sendUpdates).toHtml();
      case "updateEvent":
        return renderCalendarPatchCard(action.eventId, action.sendUpdates, action.patch).toHtml();
      default:
        return null;
    }
  }

  async getTypeScriptTypes(): Promise<string> {
    return CALENDAR_TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    // A read-only connection queues no action to approve.
    return this.ctx.props.readOnly ? [] : [CALENDAR_EVENTS_ACTION, CALENDAR_INVITATIONS_ACTION];
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>)
      : Promise<GoogleCalendarReader | GoogleCalendarSession> {
    let pendingActions = new PendingActionStore<GoogleCalendarAction>(this.ctx.storage.kv);
    let account = this.ctx.exports.UserAccount.get(
        this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
    let session = new GoogleCalendarSessionImpl(
      opts => this.#getAccessToken(opts),
      this.ctx.props.calendarId,
      this.ctx.props.availabilityMode,
      approvalQueue.dup(),
      pendingActions,
      (subresources, token, startedAt) => account.recordSharedEvents(subresources, token, startedAt),
    );
    return this.ctx.props.readOnly ? new GoogleCalendarReaderImpl(session) : session;
  }

  async applyAction(actionId: number): Promise<void> {
    let pendingActions = new PendingActionStore<GoogleCalendarAction>(this.ctx.storage.kv);
    let action = pendingActions.get(actionId);
    if (!action) {
      // The overseer records completion only after this returns, so an apply that already ran can
      // be delivered again after a lost reply or a restart; it has nothing left to do.
      if (this.ctx.storage.kv.get(this.#revertKey(actionId)) !== undefined) return;
      throw new Error(`Unknown pending Google Calendar action: ${actionId}`);
    }
    pendingActions.markApplying(actionId);

    let api = new GoogleCalendarApi(opts => this.#getAccessToken(opts));
    switch (action.type) {
      case "createEvent": {
        let created = await api.createEvent(action.calendarId, action.event, action.sendUpdates);
        pendingActions.remove(actionId);
        this.ctx.storage.kv.put<GoogleCalendarRevertInfo>(this.#revertKey(actionId), {
          type: "createdEvent",
          calendarId: action.calendarId,
          eventId: created.id,
          sendUpdates: action.sendUpdates,
        });
        return;
      }
      case "updateEvent": {
        let oldEvent = await api.getEvent(action.calendarId, action.eventId);
        // A label added in Google since it was proposed would leave the undo nothing to restore.
        if (action.patch.colorId !== undefined) validateColorId(action.patch.colorId, oldEvent);
        // Whoever approved it, it was approved as reaching nobody, or as an invitation; with guests
        // added or removed or its visibility narrowed in Google since, applying it would now email
        // people under a kind the user may not trust, or expose the event.
        let changedError = new Error(
          "The event has changed in Google Calendar since this was proposed: who is on it has " +
          "changed, or this change would widen who can see it. This attempt changed nothing. " +
          "Reject this and ask the agent to read the event again.");
        // The write below is conditional on the etag when auto-approved, so guests added since this
        // read cannot receive it, and for any colour change, whose undo restores the colour read
        // here. An event Google sent without one cannot be changed that way.
        let conditional = action.autoApprovable || action.patch.colorId !== undefined;
        if (conditional && !oldEvent.etag) {
          throw new Error(
            "Google Calendar sent this event without the version tag this change needs to apply " +
            "only to the event as it was checked. This attempt changed nothing. Reject this and " +
            "ask the agent to make the change again.");
        }
        if (action.autoApprovable) {
          let verdict = updateEventVerdict(oldEvent, action.patch);
          let submittedKind = action.invitation ? CALENDAR_INVITATIONS_ACTION : CALENDAR_EVENTS_ACTION;
          if (!verdict.autoApprovable || verdict.actionKind !== submittedKind) throw changedError;
        }
        let previous = priorCalendarPatch(oldEvent, action.patch);
        try {
          // Conditional on the version just judged, so guests added between the read and the
          // write cannot receive it.
          await api.patchEvent(
            action.calendarId, action.eventId,
            eventPatchToGoogle(action.patch), action.sendUpdates,
            conditional ? oldEvent.etag : undefined);
        } catch (error) {
          if (error instanceof GoogleCalendarApiError && error.status === 412) throw changedError;
          throw error;
        }
        pendingActions.remove(actionId);
        this.ctx.storage.kv.put<GoogleCalendarRevertInfo>(this.#revertKey(actionId), {
          type: "updatedEvent",
          calendarId: action.calendarId,
          eventId: action.eventId,
          previous,
          sendUpdates: action.sendUpdates,
        });
        return;
      }
      default: {
        const _exhaustive: never = action;
        throw new Error(`unknown action type: ${String(_exhaustive)}`);
      }
    }
  }

  async rejectAction(actionId: number): Promise<void | {restart?: boolean}> {
    let pendingActions = new PendingActionStore<GoogleCalendarAction>(this.ctx.storage.kv);
    pendingActions.remove(actionId);
  }

  async revertAction(actionId: number)
      : Promise<void | {message?: string, canRetry?: boolean, restart?: boolean}> {
    let revertInfo =
        this.ctx.storage.kv.get<GoogleCalendarRevertInfo>(this.#revertKey(actionId));
    if (!revertInfo) {
      return {
        message: "This Google Calendar action can no longer be reverted automatically. " +
            "Undo it manually from Google Calendar.",
      };
    }

    let api = new GoogleCalendarApi(opts => this.#getAccessToken(opts));
    switch (revertInfo.type) {
      case "createdEvent":
        await api.deleteEvent(revertInfo.calendarId, revertInfo.eventId, revertInfo.sendUpdates);
        break;
      case "updatedEvent":
        await api.patchEvent(
          revertInfo.calendarId, revertInfo.eventId,
          eventPatchToGoogle(revertInfo.previous), revertInfo.sendUpdates);
        break;
      default: {
        const _exhaustive: never = revertInfo;
        void _exhaustive;
      }
    }
    this.ctx.storage.kv.delete(this.#revertKey(actionId));
  }

  async setHook(_hook: Fetcher | null): Promise<void> {
    // No hooks for Google Calendar.
  }

  // Observers: every read reports what it returned from Google as subresources (see
  // CALENDAR_SUBRESOURCE_NAMESPACE and eventsReadSubresources), which the Workshop checks through
  // verifyObserverAccess().
  //
  // addObserver() covers what no read reports: describe() put the calendar's name and ID in the
  // connection's record, so every observer of a binding made since reads reported subresources
  // must be able to read the calendar, asked live. An older binding's observers still need the
  // writer or owner role, for the event reads it made before reads reported them.

  // Guards only legacy history: the foreign calendars availability checks recorded before they
  // reported them as subresources, which addObserver() keeps checking. No read records more or
  // forward-checks observers, so none are recorded. The prefix and encoding must match what earlier
  // versions recorded.
  get #observers(): ObserverTracker<string, Fetcher<GoogleVerifierApi>> {
    return new ObserverTracker(this.ctx.storage.kv, {
      setPrefix: "observedAvailabilityCalendar:",
      encode: calendarId => encodeURIComponent(calendarId),
      decode: encoded => decodeURIComponent(encoded),
      hasAccess: (verifier, calendarId) => verifier.hasCalendarFreeBusyAccess(calendarId),
      deniedMessage: calendarId =>
        `This collaborator cannot see free/busy availability for ${calendarId}, whose ` +
        "availability this workspace has read, so they cannot be allowed to observe it.",
      recordObservers: false,
    });
  }

  async addObserver(id: string, user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    let verifier = user as unknown as Fetcher<GoogleVerifierApi>;
    let {calendarId, reportsSubresources} = this.ctx.props;
    if (calendarId.endsWith(CONTACTS_CALENDAR_SUFFIX)) {
      throw new Error(
        "Google's Birthdays calendar shows each account its own contacts, so no collaborator can be " +
        "allowed to observe this one.");
    }
    if (reportsSubresources) {
      if (!(await verifier.hasCalendarReaderAccess(calendarId))) {
        throw new Error(
          "This collaborator cannot read the bound Google Calendar, so they cannot be allowed to " +
          "observe it.");
      }
    } else if (!(await verifier.hasCalendarWriterAccess(calendarId))) {
      throw new Error(
        "This collaborator does not have writer access to the bound Google Calendar, so they " +
        "cannot be allowed to observe its event details.");
    }
    await this.#observers.addObserver(id, verifier);
  }

  async removeObserver(id: string): Promise<void> {
    this.#observers.removeObserver(id);
  }

  /**
   * Checks the subresources this binding's reads report, each with the observer's own account but
   * for events, whose requirement is the same for everyone: whether roles with private access now
   * see more of their details than readers, asked once of the connected account, and only for
   * observers who don't hold such a role. Where they don't, an observer needs a reader's role on
   * the calendar; where they do, the role that sees a private event's details. Any ID Calendar
   * doesn't report fails the whole call.
   */
  async verifyObserverAccess(
      observers: {id: string, verifier: Fetcher<GatekeeperUserVerifier>}[],
      subresources: string[]): Promise<{allowedObserverIds: string[]}> {
    // Refused here rather than by the account, which also checks other Google gatekeepers'
    // subresources.
    let parsed = subresources.map(parseCalendarSubresource);
    // Nobody else's Birthdays calendar is this account's, whatever their role on its ID.
    if (parsed.some(({calendarId}) => calendarId.endsWith(CONTACTS_CALENDAR_SUFFIX))) {
      return {allowedObserverIds: []};
    }
    let required = (shared: Set<string>) => [...new Set(subresources.map((subresource, index) => {
      let resource = parsed[index];
      return resource.kind !== "event" ? subresource
        : calendarSubresourceId(resource.calendarId, shared.has(subresource) ? "events" : "private");
    }))];
    // An event on a calendar already required in full needs nothing looked up of its own.
    let whole = new Set(parsed.filter(({kind}) => kind === "calendar" || kind === "owner")
      .map(({calendarId}) => calendarId));
    let events = subresources.filter((_, index) =>
      parsed[index].kind === "event" && !whole.has(parsed[index].calendarId));
    if (events.length === 0) return verifyGoogleSubresourceAccess(observers, required(new Set()));
    // Whoever passes as though no event were still shared needs none looked up. Only a shortcut:
    // an answer Google won't give here may not be one the check below needs.
    let shortcut = await verifyGoogleSubresourceAccess(observers, required(new Set())).catch(() => undefined);
    let allowed = shortcut?.allowedObserverIds ?? [];
    let rest = observers.filter(({id}) => !allowed.includes(id));
    if (rest.length === 0) return {allowedObserverIds: allowed};
    // Nor whoever fails even as though every event still were: no answer could let them in. Unless
    // the shortcut failed, as a writer it couldn't answer for may still pass once events are known.
    if (shortcut) {
      let {allowedObserverIds: possible} = await verifyGoogleSubresourceAccess(rest, required(new Set(events)));
      rest = rest.filter(({id}) => possible.includes(id));
      if (rest.length === 0) return {allowedObserverIds: allowed};
    }
    let account = this.ctx.exports.UserAccount.get(
        this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
    let answers = await account.checkSubresourceAccess(events);
    let {allowedObserverIds: readers} = await verifyGoogleSubresourceAccess(
        rest, required(new Set(events.filter((_, index) => answers[index]))));
    return {allowedObserverIds: observers.map(({id}) => id)
        .filter(id => allowed.includes(id) || readers.includes(id))};
  }
}

class GoogleCalendarSessionImpl extends RpcTarget implements GoogleCalendarSession {
  #getToken: AccessTokenProvider;
  #api: GoogleCalendarApi;
  #calendarId: string;
  #availabilityMode: CalendarAvailabilityMode;
  #approvalQueue: RpcStub<ApprovalQueue>;
  #pendingActions: PendingActionStore<GoogleCalendarAction>;
  #recordSharedEvents: (subresources: string[], token: string, startedAt: number) => Promise<void>;

  constructor(
    getToken: AccessTokenProvider,
    calendarId: string,
    availabilityMode: CalendarAvailabilityMode,
    approvalQueue: RpcStub<ApprovalQueue>,
    pendingActions: PendingActionStore<GoogleCalendarAction>,
    recordSharedEvents: (subresources: string[], token: string, startedAt: number) => Promise<void>,
  ) {
    super();
    this.#getToken = getToken;
    this.#api = new GoogleCalendarApi(getToken);
    this.#calendarId = calendarId;
    this.#availabilityMode = availabilityMode;
    this.#approvalQueue = approvalQueue;
    this.#pendingActions = pendingActions;
    this.#recordSharedEvents = recordSharedEvents;
  }

  // The queue is a duplicate the gatekeeper was handed, and holding it keeps the session's holder
  // counted as present in the workspace.
  [Symbol.dispose](): void {
    this.#approvalQueue[Symbol.dispose]();
  }

  // Every read authorizes through here, which makes `subresources` required: each read must name
  // everything it returned from Google, since addObserver() covers only reads made before they did.
  #authorizeObservation(
      description: ObservationDescription & {subresources: string[]}): Promise<void> {
    return this.#approvalQueue.authorizeObservation(description);
  }

  async getCapabilities(): Promise<GoogleCalendarCapabilities> {
    return {availabilityMode: this.#availabilityMode, access: "write"};
  }

  async getCalendar(): Promise<GoogleCalendarInfo> {
    let calendar = await this.#api.getCalendar(this.#calendarId);
    await this.#authorizeObservation({
      title: "Read Google Calendar metadata",
      description: `Read metadata for Google Calendar ${calendar.summary} (${calendar.id}).`,
      subresources: [calendarSubresourceId(this.#calendarId, "events")],
    });
    return calendar;
  }

  async listEvents(opts: CalendarListEventsOptions): Promise<CalendarEvent[]> {
    validateCalendarTimeWindow(opts.timeMin, opts.timeMax, 366);
    // How many requests each bearer made that Google didn't refuse it for, so its answers are
    // recorded only for the credentials that gave them. A retry after a 401 names the bearer
    // refused, and one after a 403 follows the last bearer handed out, as pages are fetched one at
    // a time: either answered nothing for that request.
    let served = new Map<string, number>();
    let last: string | undefined;
    let api = new GoogleCalendarApi(async request => {
      let refused = request?.staleToken ?? (request?.reloadStored ? last : undefined);
      if (refused !== undefined) served.set(refused, (served.get(refused) ?? 1) - 1);
      last = await this.#getToken(request);
      served.set(last, (served.get(last) ?? 0) + 1);
      return last;
    });
    let startedAt = Date.now();
    let {events: listed, sharing} = await api.listEvents(this.#calendarId, opts);
    let events = applyPendingCalendarActions(listed, this.#pendingActions.list(), opts);
    // Even an empty window reveals something about the calendar, so every listing reports it. What
    // pending actions add or change is their callers' own input, which reports nothing.
    let subresources = eventsReadSubresources(this.#calendarId, sharing);
    // A listing leaves cancelled events out, so each event it shows shared is just what verifying it
    // would ask the connected account, and one bearer answered for them all. Only a warmup: a failure
    // to record them leaves verification to ask.
    let shared = subresources.filter(subresource => parseAccountSubresource(subresource).kind === "event");
    let bearers = [...served].filter(([, requests]) => requests > 0);
    if (shared.length > 0 && bearers.length === 1) {
      try {
        await this.#recordSharedEvents(shared, bearers[0][0], startedAt);
      } catch (error) {
        logger.warn("could not record a Calendar listing's shared events", {
          event: "google.calendar.shared_events.record_failed",
          error,
        });
      }
    }

    await this.#authorizeObservation({
      title: "List Google Calendar events",
      description:
          `List ${events.length} event(s) on calendar ${this.#calendarId} from ` +
          `${opts.timeMin.toISOString()} to ${opts.timeMax.toISOString()}.` +
          (opts.includeDescriptions ? " Event descriptions are included." : ""),
      subresources,
    });

    return events;
  }

  async checkAvailability(opts: {
    people: string[];
    timeMin: Date;
    timeMax: Date;
    timeZone?: string;
  }): Promise<PersonAvailability[]> {
    validateCalendarTimeWindow(opts.timeMin, opts.timeMax, 90);
    let people = [...new Set(opts.people.map(person => person.trim()).filter(Boolean))];
    if (people.length === 0) throw new Error("At least one person or calendar is required.");
    if (people.includes("primary")) {
      throw new Error(
        "Availability checks must use a stable calendar ID or email address, not the " +
        "account-relative \"primary\" alias.");
    }

    if (this.#availabilityMode === "thisCalendar" && people.some(id => id !== this.#calendarId)) {
      throw new Error(
          "This connection only allows availability for the bound calendar. Reconnect with " +
          "\"All calendars visible to me\" to check other calendars' availability.");
    }

    let availability = await this.#api.freeBusy({...opts, people});
    // The calendars whose free/busy this reveals, bound or not, each once since `people` is
    // deduplicated: not a failed lookup, which returns none.
    let subresources = availability
        .filter(result => !result.error)
        .map(result => freeBusySubresourceId(result.email));

    await this.#authorizeObservation({
      title: "Check Google Calendar availability",
      description:
          `Check free/busy availability for ${summarizePeople(people)} from ` +
          `${opts.timeMin.toISOString()} to ${opts.timeMax.toISOString()}. ` +
          "Only busy time blocks are returned; event details are not read.",
      subresources,
    });

    return availability;
  }

  async createEvent(
    event: CalendarEventDraft,
    opts?: { sendUpdates?: CalendarSendUpdates },
  ): Promise<void> {
    if (!event.title.trim()) throw new Error("Event title is required.");
    validateEventTimes(event.start, event.end);
    if (event.colorId !== undefined) validateColorId(event.colorId);
    await this.#requireWriteRole();
    let action: GoogleCalendarAction = {
      type: "createEvent",
      calendarId: this.#calendarId,
      submittedAt: Date.now(),
      sendUpdates: opts?.sendUpdates ?? "all",
      event,
    };
    let actionId = this.#pendingActions.submit(action);

    try {
      await this.#approvalQueue.submitAction(actionId, {
        title: `Create calendar event: ${event.title}`,
        // The JSON is the event exactly as it will be created, so the title, times, description,
        // location, attendee names and reminders are all there to read. None of them sits in the
        // prose, where agent text could open Markdown or HTML structure.
        ...buildDescription(
          `Create an event on calendar ${codeSpan(this.#calendarId)}.`)
          .inline("Calendar ID", this.#calendarId)
          .inline("Send updates", action.sendUpdates)
          .json("Event", event)
          .finish(),
        implementsRevert: true,
        ...createEventVerdict(event),
      });
    } catch (error) {
      if (this.#receivedDespite(actionId)) return;
      this.#pendingActions.remove(actionId);
      throw error;
    }
  }

  async updateEvent(
    eventId: string,
    patch: CalendarEventPatch,
    opts?: { sendUpdates?: CalendarSendUpdates },
  ): Promise<void> {
    if (!eventId.trim()) throw new Error("eventId is required.");
    if (Object.keys(patch).length === 0) throw new Error("patch must change at least one field.");
    let calendar = await this.#requireWriteRole();
    // Read for the verdict, which turns on who is on the event, and for the side of a start/end
    // pair the patch leaves alone. Both reach whoever sees the action or this call's error, so the
    // read is authorized as what it showed of the event; pending changes to it are caller input.
    let current = await this.#api.getEvent(this.#calendarId, eventId, calendar);
    let pending = this.#pendingActions.list();
    await this.#authorizeObservation({
      title: "Check Google Calendar event",
      description: `Check event ${eventId} on calendar ${this.#calendarId} before changing it.`,
      subresources: eventsReadSubresources(this.#calendarId, [[eventId, current.sharing]]),
    });
    if (patch.start !== undefined || patch.end !== undefined) {
      validateEventTimes(patch.start ?? current.start, patch.end ?? current.end);
    }
    if (patch.colorId !== undefined) validateColorId(patch.colorId, current);
    let verdict = updateEventVerdict(simulatedCalendarEvent(current, pending), patch);
    let action: GoogleCalendarAction = {
      type: "updateEvent",
      calendarId: this.#calendarId,
      submittedAt: Date.now(),
      sendUpdates: opts?.sendUpdates ?? "all",
      eventId,
      patch,
      autoApprovable: verdict.autoApprovable,
      invitation: verdict.actionKind === CALENDAR_INVITATIONS_ACTION,
    };
    let actionId = this.#pendingActions.submit(action);

    try {
      await this.#approvalQueue.submitAction(actionId, {
        title: `Update calendar event ${eventId}`,
        ...buildDescription(
          `Update an event on calendar ${codeSpan(this.#calendarId)}.`)
          .inline("Calendar ID", this.#calendarId)
          .inline("Event", eventId)
          .inline("Send updates", action.sendUpdates)
          .json("Changes", patch)
          .finish(),
        implementsRevert: true,
        ...verdict,
      });
    } catch (error) {
      if (this.#receivedDespite(actionId)) return;
      this.#pendingActions.remove(actionId);
      throw error;
    }
  }

  // Read for the refusal, before anything is queued: Google would refuse the write anyway, but
  // only after someone approved it. Returns the calendar, with the connected account's role.
  async #requireWriteRole(): Promise<GoogleCalendarInfo> {
    let calendar = await this.#api.getCalendar(this.#calendarId);
    if (!hasCalendarWriteRole(calendar)) {
      throw new Error(
        "The connected Google account can only read this calendar, so it can't create or change " +
        "events on it.");
    }
    return calendar;
  }

  // An auto-approval can apply an action before its submit reply arrives. Its pending record goes
  // only once the overseer has applied or rejected it, and is marked while an apply is under way
  // or has failed, so a lost reply then is no failure: reporting one would invite a repeated write,
  // and dropping the record would take away the retry.
  #receivedDespite(actionId: number): boolean {
    return this.#pendingActions.get(actionId) === undefined || this.#pendingActions.isApplying(actionId);
  }
}

const CALENDAR_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const SEND_UPDATES_LABEL: Record<CalendarSendUpdates, string> = {
  all: "Notifies all guests",
  externalOnly: "Notifies non-Google Calendar guests only",
  none: "No guest notifications",
};

function inclusiveAllDayEnd(date: string): string {
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) ? new Date(ms - 86_400_000).toISOString().slice(0, 10) : date;
}

function calendarDateBadge(time: CalendarTime): { month: string; day: string } | undefined {
  if (time.kind === "date") {
    const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(time.date);
    if (!parts) return undefined;
    const month = CALENDAR_MONTHS[Number(parts[2]) - 1];
    return month ? { month, day: String(Number(parts[3])) } : undefined;
  }
  if (!(time.dateTime instanceof Date) || Number.isNaN(time.dateTime.getTime())) return undefined;
  const tz = time.timeZone || "UTC";
  try {
    const parts = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: tz }).formatToParts(time.dateTime);
    const month = parts.find(p => p.type === "month")?.value;
    const day = parts.find(p => p.type === "day")?.value;
    return month && day ? { month, day } : undefined;
  } catch {
    return { month: CALENDAR_MONTHS[time.dateTime.getUTCMonth()] ?? "", day: String(time.dateTime.getUTCDate()) };
  }
}

function formatCalendarPoint(time: CalendarTime): string {
  if (time.kind === "date") return time.date;
  if (!(time.dateTime instanceof Date) || Number.isNaN(time.dateTime.getTime())) return "(invalid date)";
  const tz = time.timeZone || "UTC";
  try {
    // Include year, numeric UTC offset (`shortOffset`), and non-zero seconds so events in
    // different years, during a DST fall-back hour, or with sub-minute bounds stay unambiguous.
    const formatted = new Intl.DateTimeFormat("en-US", {
      weekday: "short", month: "short", day: "numeric", year: "numeric",
      hour: "numeric", minute: "2-digit",
      ...(time.dateTime.getUTCSeconds() !== 0 ? { second: "2-digit" as const } : {}),
      timeZoneName: "shortOffset", timeZone: tz,
    }).format(time.dateTime);
    return `${formatted} (${tz})`;
  } catch {
    return time.dateTime.toISOString();
  }
}

function formatCalendarRange(start: CalendarTime, end: CalendarTime): string {
  if (start.kind === "date" && end.kind === "date") {
    // Google Calendar all-day end dates are exclusive, so subtract one day to display inclusive range.
    const startMs = Date.parse(`${start.date}T00:00:00Z`);
    const endMs = Date.parse(`${end.date}T00:00:00Z`);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs - startMs === 86_400_000) {
      return `All day on ${start.date}`;
    }
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      return `All day ${start.date} to ${inclusiveAllDayEnd(end.date)}`;
    }
    return `All day ${start.date} to ${end.date}`;
  }
  return `${formatCalendarPoint(start)} to ${formatCalendarPoint(end)}`;
}

function calendarCardShell(badge: { month: string; day: string } | undefined, content: SafeHtml): SafeHtml {
  return html`<style>.ev{display:flex;gap:12px;align-items:flex-start;min-width:0;padding:12px 14px;border-radius:14px;background:var(--color-kumo-tint,#f5f5f5);color:var(--text-color-kumo-default,#111)}.cal{flex:none;width:44px;border-radius:10px;overflow:hidden;text-align:center;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.1))}.mo{padding:2px 0;font-size:10px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;background:color-mix(in srgb,var(--color-kumo-info,#2563eb) 16%,transparent);color:var(--color-kumo-info,#2563eb)}.dy{padding:4px 0 5px;font-size:18px;line-height:20px;font-weight:700;font-variant-numeric:tabular-nums}.info{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}.ttl{margin:0;font-size:15px;line-height:20px;font-weight:600;overflow-wrap:anywhere}.meta{margin:0;font-size:13px;line-height:18px;color:var(--text-color-kumo-subtle,#666);overflow-wrap:anywhere}.body{margin:2px 0 0;font-size:13.5px;line-height:19px;white-space:pre-wrap;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}.guests{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}.g{display:inline-flex;align-items:center;max-width:100%;padding:0 7px;min-height:20px;border-radius:999px;font-size:12px;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.08));overflow-wrap:anywhere}</style><div class="ev">${badge ? html`<div class="cal"><div class="mo">${badge.month}</div><div class="dy">${badge.day}</div></div>` : false}<div class="info">${content}</div></div>`;
}

function formatCalendarGuest(attendee: { email: string; displayName?: string; optional?: boolean }): string {
  const base = attendee.displayName ? `${attendee.displayName} (${attendee.email})` : attendee.email;
  return attendee.optional ? `${base} (optional)` : base;
}

function formatCalendarReminders(reminders: ReadonlyArray<{ method: "email" | "popup"; minutes: number }>): string {
  if (reminders.length === 0) return "No reminders";
  return `Reminders: ${reminders.map(r => `${r.method} ${r.minutes}m before`).join(", ")}`;
}

function renderCalendarCreateCard(event: CalendarEventDraft, sendUpdates: CalendarSendUpdates): SafeHtml {
  const badge = calendarDateBadge(event.start);
  const range = formatCalendarRange(event.start, event.end);
  const details: string[] = [];
  if (event.location) details.push(event.location);
  if (event.visibility !== undefined && event.visibility !== "default") {
    details.push(`Visibility: ${event.visibility}`);
  }
  if (event.transparency === "transparent") details.push("Show as: free");
  if (event.reminders !== undefined) details.push(formatCalendarReminders(event.reminders));
  details.push(SEND_UPDATES_LABEL[sendUpdates]);
  const excerpt = event.description ? cardExcerpt(event.description, 320) : "";
  const attendees = event.attendees ?? [];
  return calendarCardShell(badge, html`<p class="ttl">${event.title}</p><p class="meta">${range}</p><p class="meta">${details.join(" - ")}</p>${excerpt ? html`<p class="body">${excerpt}</p>` : false}${attendees.length ? html`<div class="guests">${attendees.map(a => html`<span class="g">${formatCalendarGuest(a)}</span>`)}</div>` : false}`);
}

function renderCalendarPatchCard(
  eventId: string, sendUpdates: CalendarSendUpdates, patch: CalendarEventPatch,
): SafeHtml {
  const badge = patch.start ? calendarDateBadge(patch.start) : undefined;
  const timeLine = patch.start && patch.end
    ? formatCalendarRange(patch.start, patch.end)
    : patch.start
      ? `Starts ${formatCalendarPoint(patch.start)}`
      : patch.end
        ? (patch.end.kind === "date"
          ? `Ends ${inclusiveAllDayEnd(patch.end.date)} (all day)`
          : `Ends ${formatCalendarPoint(patch.end)}`)
        : undefined;
  const details: string[] = [];
  if (patch.location !== undefined) details.push(patch.location ? `Location: ${patch.location}` : "Location cleared");
  if (patch.description === "") details.push("Description cleared");
  if (patch.colorId !== undefined) details.push(patch.colorId === null ? "Color reset to calendar default" : `Color: ${patch.colorId}`);
  if (patch.visibility !== undefined) details.push(`Visibility: ${patch.visibility}`);
  if (patch.transparency !== undefined) details.push(`Show as: ${patch.transparency === "transparent" ? "free" : "busy"}`);
  details.push(SEND_UPDATES_LABEL[sendUpdates]);
  const excerpt = patch.description !== undefined && patch.description !== "" ? cardExcerpt(patch.description, 320) : "";
  return calendarCardShell(badge, html`<p class="ttl">${patch.title ?? `Event ${eventId}`}</p>${timeLine ? html`<p class="meta">${timeLine}</p>` : false}<p class="meta">${details.join(" - ")}</p>${excerpt ? html`<p class="body">${excerpt}</p>` : false}${patch.attendees !== undefined ? (patch.attendees.length ? html`<p class="meta">Replace guest list with</p><div class="guests">${patch.attendees.map(a => html`<span class="g">${formatCalendarGuest(a)}</span>`)}</div>` : html`<p class="meta">Attendees cleared</p>`) : false}`);
}

/**
 * A read-only connection's session: the reads of the session it wraps and nothing else, so what the
 * agent holds has no way to create or change events.
 */
@validateRpc()
class GoogleCalendarReaderImpl extends RpcTarget implements GoogleCalendarReader {
  #session: GoogleCalendarSessionImpl;

  constructor(session: GoogleCalendarSessionImpl) {
    super();
    this.#session = session;
  }

  [Symbol.dispose](): void {
    this.#session[Symbol.dispose]();
  }

  async getCapabilities(): Promise<GoogleCalendarCapabilities> {
    return {...await this.#session.getCapabilities(), access: "read"};
  }

  getCalendar(): Promise<GoogleCalendarInfo> {
    return this.#session.getCalendar();
  }

  listEvents(opts: CalendarListEventsOptions): Promise<CalendarEvent[]> {
    return this.#session.listEvents(opts);
  }

  checkAvailability(opts: Parameters<GoogleCalendarReader["checkAvailability"]>[0]): Promise<PersonAvailability[]> {
    return this.#session.checkAvailability(opts);
  }
}

// =======================================================================================
// Google Drive Gatekeeper
// =======================================================================================

/** Said of a write whose earlier send is in doubt while another Google account is connected. */
const SEND_IN_DOUBT_OTHER_ACCOUNT =
  "An earlier attempt at this may already have changed the file, and it was made as another " +
  "Google account than the one connected now, so it can't be checked or finished as this one. " +
  "Reconnect as the account that queued it and approve it again, which first checks the file. " +
  "Or check the file on Google Drive, then reject this to clear it.";

/** Said of an approval Google did not tell in time which account is connected. */
const IDENTITY_UNANSWERED =
  "Google Drive did not say in time which account is connected, so nothing was sent this time. " +
  "Approving it again tries once more.";
/** The same, of a write an earlier send of which may have landed. */
const IDENTITY_UNANSWERED_IN_DOUBT =
  "Google Drive did not say in time which account is connected, so nothing was sent this time. " +
  "An earlier attempt at this may already have made the change; approving it again first " +
  "checks for it.";

/**
 * Where an exact-file binding keeps which editor its file is, if any, as its describe() last read
 * it: its catalog lists only that editor's kinds, and is answered without asking Google.
 */
const BOUND_FILE_EDITOR_KEY = "driveEditors:boundFile";

/**
 * What a Drive binding names: its owner's account, its scope and its access level, or a folder not
 * created yet.
 */
export type GoogleDriveGatekeeperImplProps = {
  userObjectId: string;
  scope: DriveBindingScope;
  /** `"write"` when the connection was made read and write; absent on a read-only one. */
  access?: DriveAccessLevel;
} | SimulatedFileProps;

@validateRpc()
export class GoogleDriveGatekeeperImpl
    extends DurableObject<Env, GoogleDriveGatekeeperImplProps>
    implements Gatekeeper<GoogleDriveSessionImpl | UncreatedDriveFolderSessionImpl> {
  #creating = new Mutex();
  #tokens = new AccessTokenCache(opts => this.#account().getAccessToken(opts));
  #api = new DriveApi(opts => this.#getAccessToken(opts));
  #journal = new ActionJournal<DriveAction>(this.ctx.storage.kv, { namespace: "drive" });
  #attempts = writeAttempts(this.ctx.storage.kv);
  #madeFiles = madeFiles(this.ctx.storage.kv);
  /** Each upload's bytes, from when it is queued until it is decided, as an approval reads them. */
  #uploadFiles = new ActionFileStore(this.ctx.storage, UPLOAD_FILE_STORE);
  /** The same bytes as sessions read them and decisions delete them: kept for a read still open. */
  #uploads = new ReadHeldUploads(this.#uploadFiles);
  /**
   * The one token an approval of a sharing change, a move, a copy or an upload sends everything
   * under, while that approval runs (see applyAction()). Approvals run one at a time, behind #reads.
   */
  #approvalToken: string | undefined;
  /**
   * The Drive client the action handlers use. While an approval's token is set it answers that
   * token to every request, a refresh or a reload asked for after a 401 or a 403 included, so
   * nothing the approval sends after its identity read goes a second time under other credentials. Otherwise it is the connection's own
   * provider, under which a comment is applied.
   */
  #applyApi = new DriveApi(async opts => this.#approvalToken ?? this.#getAccessToken(opts));
  #host = {
    api: this.#applyApi,
    // Comments that quote a Doc and suggested edits are sent through Docs, under the same token.
    docs: new GoogleDocsApi(async opts => this.#approvalToken ?? this.#getAccessToken(opts)),
    scope: () => this.#scope, writeRefusal: () => this.#writeRefusal(),
    attempts: this.#attempts,
    madeFiles: this.#madeFiles,
    uploads: this.#uploadFiles,
    queued: () => this.#journal.listPending(),
    // An edit is not tied to an account, so it is sent under the connection's own token.
    editors: {
      slides: (fileId: string) => ({ api: this.#editApis.slides, presentationId: fileId }),
      sheets: (fileId: string) => this.#editors.sheetsHost(fileId),
      docs: (fileId: string) => this.#editors.docsHost(fileId),
      prove: (editor: DriveEditorName, target: DriveWriteTargetPayload, id: number) =>
        this.#editors.prove(editor, target, id),
    },
  };
  #editApis = {
    slides: new GoogleSlidesApi(opts => this.#getAccessToken(opts)),
    sheets: new GoogleSheetsApi(opts => this.#getAccessToken(opts)),
    docs: new GoogleDocsApi(opts => this.#getAccessToken(opts)),
  };
  #actions = DRIVE_ACTIONS.bind(this.#journal, this.#host);
  #reads = new ReadGate();
  /** The binding's Drive writes, queued one at a time; see {@link DriveWriteQueue.submit}. */
  #submissions = new SerialTaskQueue();
  /** The connection's Doc store, made at the first Doc it opens, since most connections open none. */
  #docs = lazyDocStore(this.ctx.storage);
  #editors = new DriveFileEditors({
    kv: this.ctx.storage.kv,
    sheets: this.#editApis.sheets,
    docs: this.#editApis.docs,
    drive: this.#api,
    journal: this.#journal,
    submit: (queue, name, payload) =>
      this.#actions.submit(queue, name as keyof DriveActions, payload as never),
    apply: id => this.#actions.apply(id),
    reject: id => this.#actions.reject(id),
    writeRefusal: () => this.#writeRefusal(),
    locate: target => proveTarget(this.#host, target),
    docStore: this.#docs,
  });

  #account() {
    return this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.#bound.userObjectId));
  }

  /**
   * Whether the connection may make changes: it was made read and write, and the deployment lets
   * Drive connections write. Anything else is read-only in every respect, a folder not created yet
   * included.
   */
  get #writes(): boolean {
    return !isSimulated(this.ctx.props) && this.ctx.props.access === "write" &&
      driveAccessCap(this.env) === "write";
  }

  /**
   * Whether the account holds the Drive writes grant, read live so a withdrawal counts at once.
   *
   * An account that does not is asked for its token, past this binding's memo of it. A disconnected
   * account records no grant either, and allowing changes cannot restore its connection, so a
   * write on it fails there as every read of the binding does, rather than name that step.
   */
  async #holdsWritesGrant(): Promise<boolean> {
    if ((await this.#account().getGrantedResourceUrlPatterns()).includes(DRIVE_WRITES_GRANT)) {
      return true;
    }
    await this.#getAccessToken({ reloadStored: true });
    return false;
  }

  /** Why this binding cannot make changes now, if it cannot: asked at queue and at apply. */
  #writeRefusal(): Promise<string | undefined> {
    return writeRefusal({
      deployment: driveAccessCap(this.env), access: this.#bound.access, scope: this.#scope,
      holdsGrant: () => this.#holdsWritesGrant(),
    });
  }

  #getAccessToken(opts?: AccessTokenRequest): Promise<string> {
    return this.#tokens.get(opts);
  }

  /** The account, scope and access this binding has, which a folder not yet created has not. */
  get #bound(): { userObjectId: string; scope: DriveBindingScope; access?: DriveAccessLevel } {
    return boundProps(this.ctx.props, "driveFolder");
  }

  /** The Google account `api`'s token is for, asked of Drive, given up on when `signal` aborts. */
  async #identity(api: DriveApi, signal?: AbortSignal): Promise<DriveActor> {
    try {
      return await api.getAccountIdentity(signal);
    } catch (error) {
      // A token with no Drive scope: the account does not hold the grant, and that is what to say.
      if (isInsufficientScope(error)) throw new Error(WRITES_GRANT_MISSING, { cause: error });
      throw error;
    }
  }

  /**
   * The Google account this connection acts as now, for a call that queues a write. This object
   * keeps the token it last used until that token nears expiry, and a reconnect does not revoke
   * the one before it, so without the reload a connection switched to another Google account
   * would answer as the first for up to a token's lifetime, and a write would be staged under it.
   */
  async #actor(): Promise<DriveActor> {
    // Replaces the kept token with the account's stored one, minting nothing while that is good.
    await this.#getAccessToken({ reloadStored: true });
    return this.#identity(this.#api);
  }

  async describe(): Promise<ResourceDescription> {
    let props = this.ctx.props;
    if (isSimulated(props)) {
      let { title } = props.creation;
      return {
        url: nativeFileUrl("driveFolder"),
        title,
        snippet: `Google Drive folder: ${title} (empty; not created yet)`,
        suggestedBindingName: "GOOGLE_DRIVE_FOLDER",
        // Created as a read-only connection, as a resource URL without `?access=write` is.
        tsType: "GoogleDriveFolderReadSession",
      };
    }
    let scope = this.#scope;
    let write = this.#writes;
    // The title is where a connection's level is said to people and to the agent.
    let titled = (title: string) => write ? `${title} (read and write)` : title;
    if (scope.kind === "account") {
      let reads = "find files anywhere this Google account can read in Drive, read native Google Docs, Sheets and Slides and export them with exportFile(), read PDFs' text with readPdf() and any other file's bytes with readFile()";
      return {
        url: GOOGLE_DRIVE_RESOURCE.urlPattern,
        title: titled("Google Drive Account"),
        snippet: write
          ? `Read and write: ${reads}, queue edits to Google Docs, Sheets and Slides files, read and queue comments, change who files are shared with, and move, copy and upload files`
          : `Read-only: ${reads}, and read comments`,
        suggestedBindingName: "GOOGLE_DRIVE",
        tsType: write ? "GoogleDriveSession" : "GoogleDriveReadSession",
      };
    }
    let api = this.#api;
    if (scope.kind === "folder") {
      // Validated here too, so a hand-built resource URL fails at connect rather than minting a
      // presentable binding whose every call then refuses.
      let folder = await readFolderRoot(scope.folderId, id => api.getFile(id));
      let reads = "list and search direct children, navigate child folders, follow shortcuts among them to files and folders elsewhere in Drive for reading, read native Google Docs, Sheets and Slides and export them with exportFile(), read PDFs' text with readPdf() and any other file's bytes with readFile()";
      return {
        // The natural browser URL, not the internal `_resource` selector the grant is keyed on.
        url: `https://drive.google.com/drive/folders/${encodeURIComponent(scope.folderId)}`,
        title: titled(folder.name),
        snippet: write
          ? `Read and write: ${reads}, queue edits to Google Docs, Sheets and Slides files among direct children, read and queue comments on direct children, change who they and the folder are shared with, move and copy them, and upload files within Drive folder "${folder.name}"`
          : `Read-only: ${reads}, and read comments on direct children in Drive folder "${folder.name}"`,
        suggestedBindingName: "GOOGLE_DRIVE_FOLDER",
        tsType: write ? "GoogleDriveFolderSession" : "GoogleDriveFolderReadSession",
      };
    }
    let file = await api.getFile(scope.fileId);
    let editor: DriveEditorName | null = editorOfMimeType(file.mimeType) ?? null;
    this.ctx.storage.kv.put(BOUND_FILE_EDITOR_KEY, editor);
    return {
      url: `https://drive.google.com/file/d/${encodeURIComponent(scope.fileId)}/view`,
      title: titled(file.name),
      snippet: write
        ? `Read and write: read metadata and, when native, Google Doc, Sheet or Slides content or with exportFile() an export of it, with readPdf() a PDF's text, or with readFile() the bytes of any other file, from Drive file "${file.name}", queue edits to it when it is a Google Docs, Sheets or Slides file, read and queue comments on it, and change who it is shared with`
        : `Read-only: read metadata and, when native, Google Doc, Sheet or Slides content or with exportFile() an export of it, with readPdf() a PDF's text, or with readFile() the bytes of any other file, and comments, from Drive file "${file.name}"`,
      suggestedBindingName: "GOOGLE_DRIVE_FILE",
      tsType: write ? "GoogleDriveFileSession" : "GoogleDriveReadSession",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return getGoogleDriveTypesCode(this.#writes);
  }

  /**
   * The preview of a file an edit's `location` names: the one each kind of file has when
   * connected on its own, all three behind one entry, since this is asked before any file is
   * named. The entry opens the file its host sends it to, by the methods an agent opens one
   * with, and starts the preview of its kind. A Drive connection has no preview of itself.
   */
  async getGadgetUi(): Promise<UiModule[]> {
    return DRIVE_PREVIEW_FILES;
  }

  /**
   * A read-only binding submits nothing, so it lists no kind. An exact-file binding lists the
   * kinds of its file's editor alone, once describe() has read which that is, and no copies or
   * uploads, which it cannot make.
   */
  async getAutoApprovableActions(): Promise<ActionKind[]> {
    if (!this.#writes) return [];
    let kinds = this.#actions.autoApprovableKinds();
    if (this.#scope.kind !== "file") return kinds;
    let bound = this.ctx.storage.kv.get<DriveEditorName | null>(BOUND_FILE_EDITOR_KEY);
    return kinds.filter(({ tag }) => {
      if ([DRIVE_COPIES.tag, DRIVE_EXPORT_COPIES.tag, DRIVE_UPLOADS.tag].includes(tag)) return false;
      let editor = editorOfTag(tag);
      return editor === undefined || editor === bound;
    });
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<GoogleDriveSessionImpl | UncreatedDriveFolderSessionImpl> {
    let props = this.ctx.props;
    if (isSimulated(props)) return new UncreatedDriveFolderSessionImpl(props.creation.title, approvalQueue.dup());
    // Only an undecided or claimed write can be applied again, so no other marker is read again.
    let pending = this.#journal.listPending();
    this.#attempts.sweep(new Set(pending.map(({ id }) => id)));
    this.#pruneUploads();
    this.#editors.sweep();
    let getDriveAccessToken = (opts?: AccessTokenRequest) => this.#getAccessToken(opts);
    let convertPdf = pdfConverter(this.env);
    let writes: DriveQueue = {
      access: this.#writes ? "write" : "read",
      writeRefusal: () => this.#writeRefusal(),
      actor: () => this.#actor(),
      useStoredToken: async () => {
        await this.#getAccessToken({ reloadStored: true });
      },
      submit: (queue, kind, payload, fence, refuse) => this.#submissions.run(async () => {
        let refused = refuse && await this.#reads.read(async () => refuse(this.#journal.listPending()));
        if (refused !== undefined) throw new Error(refused);
        return this.#actions.submit(queue, kind, payload, fence ? { fence } : undefined);
      }),
      undecided: read => this.#reads.read(() => read(this.#journal.listUndecided())),
      // A claim an approval left behind is taken up by the next one (see #adoptOrphanedClaim()),
      // so it waits as much as an undecided write does. Reads wait behind a running approval, so
      // none sees the claim that approval holds.
      waiting: read => this.#reads.read(() => read(this.#journal.listPending())),
      queued: () => this.#journal.listPending(),
      madeFile: id => this.#madeFiles.get(id),
      attempted: id => this.#attempts.get(id) !== undefined,
      uploads: this.#uploads,
    };
    return new GoogleDriveSessionImpl(
      this.#api,
      new GoogleDocsApi(getDriveAccessToken),
      new GoogleSheetsApi(getDriveAccessToken),
      new GoogleSlidesApi(getDriveAccessToken),
      convertPdf,
      this.#scope,
      approvalQueue.dup(),
      writes,
      // A read-only binding's native sessions have no write method at all.
      this.#writes ? this.#editors : undefined,
      undefined,
      // They keep their Docs with the file's pending edits all the same: an edit waits in the
      // journal while the deployment's setting refuses writes, and what it made stays stored.
      fileId => this.#editors.docCopies(fileId),
      // A refused file the connection stores a copy of loses it where the connection does not
      // reach the file, on a read-only connection as on any other.
      (fileId, file, path) => this.#editors.docRefused(fileId, file, path),
    );
  }

  async applyCreation(creator: Fetcher<GatekeeperUserVerifier>, configuration: string | null)
      : Promise<{class: DurableObjectClass<Gatekeeper<any>>, resourceUrl: string}> {
    return this.#creating.run(async () => {
      let { userObjectId, fileId, resourceUrl } = await createFileOnce(this.ctx, creator, "driveFolder", configuration);
      let props: GoogleDriveGatekeeperImplProps = { userObjectId, scope: { kind: "folder", folderId: fileId } };
      return { class: this.ctx.exports.GoogleDriveGatekeeperImpl({ props }), resourceUrl };
    });
  }

  /**
   * Applies a write, and then drops its attempt marker. The marker outlives the send it records
   * until the action's record is settled, so that a retry of an apply that ended in between finds
   * it and looks for what that send made.
   */
  applyAction(actionId: number, _cache: RpcStub<GitCache>): Promise<void> {
    // A decision is a use of the connection: a stored Doc past its expiry goes before it.
    this.#editors.tendDocCopies();
    // An edit is applied in its file's turn, which a comment's reads need not wait for.
    let edit = this.#editors.apply(actionId);
    if (edit) return edit;
    let release = this.#uploadRelease(actionId);
    return this.#reads.resolve(async () => {
      // A sharing change, a move, a copy or an upload was staged under the Google account that
      // queued it. Only a record still to be applied needs the account asked: the kit answers an
      // applied or failed one from what it stored, and that must not depend on Google answering.
      let record = this.#journal.get(actionId);
      let settled = record === undefined || record.state === "failed" ||
        this.#journal.wasApplied(actionId);
      if (!record?.fence || settled) {
        // A rename is checked and made as the account connected now, under one verified token,
        // as a fenced write is below: a reconnect does not revoke the token this object kept of
        // the one before it, and one meanwhile cannot split the scope proof from the change. A
        // comment keeps the token it has: whether an earlier send of it landed is read by its
        // author, which Drive answers relative to whoever asks.
        if (!settled && record?.action.kind === "renameFile") {
          await this.#pinApprovalAccount(actionId);
        }
        this.#adoptOrphanedClaim(actionId);
        let [comment] = record ? commentEntries([{ id: actionId, ...record }]) : [];
        try {
          await this.#actions.apply(actionId);
        } finally {
          this.#approvalToken = undefined;
          // Also for a send that failed, which may have landed: the snapshot held of a Doc
          // commented on builds no edit after it.
          if (comment) {
            this.#editors.commented(comment.action.payload.fileId, comment.action.kind === "suggestEdit");
          }
        }
        this.#attempts.delete(actionId);
        return;
      }
      // Everything this approval asks of Drive after the identity read goes out under the token
      // that read was answered under: the look, the checks and the change. So the account that
      // passes the fence is the one the change is made as, whatever is connected meanwhile, and a
      // request Google refuses is never sent again under other credentials. The read itself starts
      // from the token the account stores now and may refresh it, as a token Google stopped
      // accepting before its recorded expiry needs: the fence then checks whatever answered.
      try {
        let actor = await this.#pinApprovalAccount(actionId);
        if (record.fence.generation !== actor.permissionId &&
            this.#attempts.get(actionId) !== undefined) {
          // The kit would fail it for good and say to submit again. An earlier send may have
          // landed, and the account that can check it may be connected again: leave it as it is.
          driveLogger.warn("a Drive write with a send in doubt met another Google account", {
            event: "drive.apply.account.changed", actionId, actionKind: record.action.kind,
            outcome: "unknown",
          });
          throw new Error(SEND_IN_DOUBT_OTHER_ACCOUNT);
        }
        this.#adoptOrphanedClaim(actionId);
        await this.#actions.apply(actionId, { generation: actor.permissionId });
        this.#attempts.delete(actionId);
      } finally {
        this.#approvalToken = undefined;
      }
    }).finally(release);
  }

  /**
   * The Google account connected now, read from the token the account stores and refreshed if
   * Google no longer accepts it; the token that answered is the one the rest of the approval uses.
   * The read, the reload of the stored token it starts from included, has the approval's read
   * deadline, as it holds the binding's decisions; past it, approval `actionId` fails having sent
   * nothing, saying so, and that an earlier send may have landed when one of it is in doubt. The
   * caller clears `#approvalToken` when the approval ends.
   */
  async #pinApprovalAccount(actionId: number): Promise<DriveActor> {
    let verified: string | undefined;
    // The request's first token, asked with no options, is the stored one; a retry asks its own.
    let api = new DriveApi(async opts =>
      (verified = await this.#getAccessToken(opts ?? { reloadStored: true })));
    let actor = await readForApproval(signal => this.#identity(api, signal), error => {
      throw new Error(this.#attempts.get(actionId) === undefined
        ? IDENTITY_UNANSWERED : IDENTITY_UNANSWERED_IN_DOUBT, { cause: error });
    });
    this.#approvalToken = verified;
    return actor;
  }

  /**
   * Withdraws a write, whatever an earlier send of it did: what that send made stays on the file,
   * and nothing applies the action again, so its attempt marker goes with it.
   */
  rejectAction(actionId: number): Promise<void | { restart?: boolean }> {
    // A decision is a use of the connection: a stored Doc past its expiry goes before it.
    this.#editors.tendDocCopies();
    let edit = this.#editors.reject(actionId);
    if (edit) return edit;
    let release = this.#uploadRelease(actionId);
    return this.#reads.resolve(async () => {
      await this.#actions.reject(actionId);
      this.#attempts.delete(actionId);
    }).finally(release);
  }

  /**
   * What lets go of upload `actionId`'s bytes once its resolution ends: they are deleted once its
   * record is gone or settled, and so are those over an hour old of any upload nothing can apply
   * and no call still queues. A staged record keeps them: an approval can run before the queue
   * answers its submission, which then completes. The bytes are found before the resolution
   * starts, since an applied or rejected record is retired.
   */
  #uploadRelease(actionId: number): () => void {
    let record = this.#journal.get(actionId);
    let file = record && uploadFileOf(record);
    return () => {
      if (!file) return;
      let state = this.#journal.get(actionId)?.state;
      if (state === undefined || state === "failed" || state === "applied") this.#uploads.delete(file);
      this.#pruneUploads();
    };
  }

  /**
   * Deletes the bytes of every upload captured over an hour ago that no unsettled record holds,
   * nor a call still on its way into the queue or a read still open ({@link ReadHeldUploads}). A
   * staged record or a call holds them however long ago their capture began, since its submission
   * can still complete.
   */
  #pruneUploads(): void {
    let held = new Set(this.#journal.listUnsettled().flatMap(entry => uploadFileOf(entry)?.handle ?? []));
    this.#uploads.pruneUnreferenced(held, Date.now() - UPLOAD_GRACE_MS);
  }

  revertAction(_action: number): Promise<void> {
    throw new Error("Google Drive changes cannot be reverted automatically.");
  }

  /**
   * Hands a claim an earlier apply left behind back to the action set as undecided, rather than
   * let it be failed as of unknown outcome: the send's attempt marker decides instead. With one,
   * applying looks for what the send made before anything is sent again. Without one, no send of
   * the write is in doubt: none was made, or each one made is known to have changed nothing. A
   * marker is kept until its action is applied or rejected so that this holds. Resolutions run
   * one at a time behind the read gate, so a claim found here is never one this activation holds.
   */
  #adoptOrphanedClaim(actionId: number): void {
    if (this.#journal.get(actionId)?.state === "claimed") this.#journal.restorePending(actionId);
  }

  // Observers: every read reports the Drive units it depends on as subresources (see
  // file-subresources.ts), which the Workshop checks through verifyObserverAccess(): each file
  // whose metadata, comments or sharing it returned, each file whose PDF text or bytes it returned
  // (as content, which needs leave to download), each folder it listed, and each native file
  // whose content it read, Docs, Sheets and Slides included. A read whose answer is relative to
  // the connected account (an account binding's empty search, a folder it cannot list, a file it
  // cannot see, comment on or share, the top level of its own My Drive named as a sharing
  // target, or a move it may not make) reports `[]`; a folder binding's search reports its
  // folders even when empty. Account-binding invisible-file 403/404 probes return one generic
  // error without Google's per-file reason. The tracker no longer records what reads reveal. It
  // keeps what addObserver() still enforces: a Drive grant, the bound folder or file (seeded
  // below), the units reads recorded before they reported subresources, and the admission fence
  // earlier releases latched after owner-relative reads.

  #observerTracker(): ObserverTracker<DriveObservation, Fetcher<GoogleVerifierApi>> {
    return driveObserverTracker<Fetcher<GoogleVerifierApi>>(
      this.ctx.storage.kv, this.#scope,
      (verifier, observations) => verifier.verifyDriveObservations([...observations]));
  }

  get #scope(): DriveBindingScope {
    return requireDriveBindingScope(this.#bound.scope);
  }

  async addObserver(id: string, user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    await this.#observerTracker().addObserver(id, user as unknown as Fetcher<GoogleVerifierApi>);
  }

  async removeObserver(id: string): Promise<void> {
    // A folder not created yet tracks no observer.
    if (isSimulated(this.ctx.props)) return;
    this.#observerTracker().removeObserver(id);
  }

  /**
   * Checks the Drive, Docs, Sheets and Slides subresources this binding's reads report, failing
   * the whole call for any other ID. Each observer's UserAccount answers whether their own account
   * can see each file, download each file's content, list each folder and open each native file,
   * reusing recent answers (see UserAccount.checkSubresourceAccess).
   */
  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    requireFileSubresources(
      subresources, ["file", "content", "folder", "document", "spreadsheet", "presentation"]);
    return verifyGoogleSubresourceAccess(observers, subresources);
  }

  async describeAccess(subresources: string[]): Promise<AccessDescription> {
    if (isSimulated(this.ctx.props)) return {};
    // Legacy tracked reads and the withholding fence remain checks for addObserver(), not preflight.
    return describeDriveAccess(opts => this.#getAccessToken(opts), scopeRoot(this.#scope), subresources);
  }
}

/** The refusal for a comment write on a folder: Drive answers one with a server error, every time. */
const FOLDER_COMMENT_REFUSED = "A Google Drive folder cannot take comments.";

/** The refusal for an account connected before Drive bindings could read file content. */
function contentAccessMissing(what: string): string {
  return "This Google account was connected before Drive bindings could read file content. " +
    `Reconnect it in Workshop to read ${what}.`;
}

/** A failed file download as a file read reports it. */
function fileReadError(error: unknown): unknown {
  if (lacksFileContentAccess(error)) return new Error(contentAccessMissing("Drive files"));
  // Only a file that shrank since its size was read refuses a range inside that size.
  if (error instanceof DriveApiRequestError && error.status === 416) return new Error(FILE_CHANGED);
  return error;
}

/** Said of an export of a file with edits this binding queued that are still waiting. */
const EXPORT_EDITS_WAITING =
  "That file has changes waiting for approval, which an export would leave out: Google Drive " +
  "exports the file as it is on Drive. Export it once they are decided.";

/** Said of a copy of a file with edits this binding queued that are still waiting. */
const COPY_EDITS_WAITING =
  "That file has changes waiting for approval, which a copy would leave out: Google Drive " +
  "copies the file as it is on Drive. Copy it once they are decided.";

/**
 * `message` while an edit this binding queued to `fileId` is among `pending`. Drive exports and
 * copies the file as Google has it, and the binding's own reads show its edits waiting as if
 * made, so an export or a copy without them would pass for one of the file as read.
 */
function editsWaiting(
  fileId: string, pending: readonly QueuedWrite[], message: string,
): string | undefined {
  return pending.some(({ action }) => editedFile(action)?.target.fileId === fileId)
    ? message : undefined;
}

/** Said of a read of an exported copy that still waits, which names the export of its source. */
function exportCopyWaiting(sourceId: string, format: DriveExportFormat): string {
  return "That file is an exported copy still waiting for approval: Google exports the file only " +
    "when the copy is approved. Read the export of the file as it is now with " +
    `exportFile(${JSON.stringify(sourceId)}, ${JSON.stringify(format)}) from a session that ` +
    "reaches that file, or wait for the copy to be approved.";
}

/** What a copy's or an upload's payload says of the folder it goes into, as its scope check found it. */
function destinationPayload(target: DriveUploadDestination) {
  return {
    toFolderId: target.toFolderId,
    ...(target.toName === undefined ? {} : { toName: shownFileName(target.toName) }),
    ...(target.toMyDrive ? { toMyDrive: true as const } : {}),
    ...(target.driveId ? { driveId: target.driveId } : {}),
    ...(target.folderIds ? { folderIds: target.folderIds } : {}),
  };
}
/** Said of an export Google refuses for its size. */
const EXPORT_TOO_LARGE =
  "Google Drive exports at most 10 MB, and this file is larger in that format. Export it to a " +
  "leaner one, such as md or txt rather than pdf, or csv for one sheet of a spreadsheet.";

/** A failed export as an export reports it. */
function fileExportError(error: unknown): unknown {
  if (lacksFileContentAccess(error)) return new Error(contentAccessMissing("Drive files"));
  return error;
}

/** Whether `error` is Google's refusal of an export over its 10 MB limit. */
function exportTooLarge(error: unknown): boolean {
  return error instanceof DriveApiRequestError && error.status === 403 &&
    error.reason === "exportSizeLimitExceeded";
}

/** The same refusal for a comment listing, which needs the same access. */
const COMMENTS_ACCESS_MISSING =
  "This Google account was connected before Drive bindings could read file content. Reconnect " +
  "it in Workshop to read comments.";

/**
 * Said before a write refusal that answers a listing: each speaks of changes, and none was asked
 * for.
 */
const LISTING_TAKES_WRITES = "Seeing who a file is shared with takes what changing it takes.";

/** Said before the read-only refusal of an all-of-Drive binding, which names a single-file URL. */
const MOVE_NEEDS_A_FOLDER =
  "Moving takes a folder or all-of-Drive connection: the single-file connection named below " +
  "cannot move a file.";

/**
 * Said of a write in a folder opened through a shortcut, which reads follow and writes do not: the
 * folder is not in the connected one.
 */
const THROUGH_SHORTCUT =
  "This folder was opened through a shortcut, so its files can be read here but not changed, " +
  "commented on, shared, listed for who they are shared with, or moved.";

/**
 * How many times a listing's last page is read while files into its folder are decided, before
 * it is answered as last read.
 */
const LAST_PAGE_FETCHES = 3;

/** Refuses a `pending:` ID that names no copy or upload this session can see. */
function namesNoFile(): never {
  throw new Error(NAMES_NO_FILE);
}

/** The Drive session methods that open a native file. */
type NativeOpener = "openGoogleDoc" | "openGoogleSheet" | "openGoogleSlides";

/**
 * Drive RPC session implementation, exported for workerd contract coverage. One class serves every
 * scope and access level. A native opener answers the session the binding's access hands out, a
 * read session or an editable one that extends it, and a folder opens another such session, so
 * those are typed as the reads.
 */
@validateRpc()
export class GoogleDriveSessionImpl extends RpcTarget
    implements Omit<GoogleDriveSession, NativeOpener>,
      Omit<GoogleDriveFolderSession, NativeOpener | "openFolder">,
      Pick<GoogleDriveReadSession, NativeOpener>, Pick<GoogleDriveFolderReadSession, "openFolder"> {
  #core: DriveCore;
  #driveApi: DriveApi;
  #docsApi: GoogleDocsApi;
  #sheetsApi: GoogleSheetsApi;
  #slidesApi: GoogleSlidesApi;
  /** Absent when the deployment has no Workers AI binding, so PDFs cannot be read. */
  #convertPdf: PdfConverter | undefined;
  #scope: DriveBindingScope;
  /** Set exactly when the scope is a folder, so no core has to be built to learn which it is. */
  #location?: FolderLocation;
  #approvalQueue: RpcStub<ApprovalQueue>;
  #writes: DriveQueue;
  /** The binding's edits of native files; absent on a read-only binding. */
  #editors: DriveFileEditors | undefined;
  /** What the connection's store keeps of a Doc; absent for a session built with no storage. */
  #docCopies: ((fileId: string) => DriveDocCopies) | undefined;
  /** Told of each file a folder session is refused; a function of the connection's editors. */
  #docRefused: DriveFolderSessionCoreOptions["refused"];

  constructor(
    driveApi: DriveApi,
    docsApi: GoogleDocsApi,
    sheetsApi: GoogleSheetsApi,
    slidesApi: GoogleSlidesApi,
    convertPdf: PdfConverter | undefined,
    scope: DriveBindingScope,
    approvalQueue: RpcStub<ApprovalQueue>,
    writes: DriveQueue,
    editors: DriveFileEditors | undefined,
    location?: FolderLocation,
    /**
     * What the connection's Doc store keeps of a file, with the file's pending edits
     * (`DriveFileEditors.docCopies`). A session built with none reads each Doc in hand
     * (`inHandDocCopies`) and stores nothing.
     */
    docCopies?: (fileId: string) => DriveDocCopies,
    /**
     * Told of each file a folder session of the connection is refused
     * (`DriveFileEditors.docRefused`). A session built with none tells no one.
     */
    docRefused?: DriveFolderSessionCoreOptions["refused"],
  ) {
    super();
    this.#driveApi = driveApi;
    this.#docsApi = docsApi;
    this.#sheetsApi = sheetsApi;
    this.#slidesApi = slidesApi;
    this.#convertPdf = convertPdf;
    this.#scope = scope;
    this.#location = scope.kind === "folder"
      ? location ?? {folderIds: [scope.folderId]}
      : undefined;
    this.#approvalQueue = approvalQueue;
    this.#writes = writes;
    this.#editors = editors;
    this.#docCopies = docCopies;
    this.#docRefused = docRefused;
    this.#core = this.#coreFor(this.#approvalQueue);
  }

  [Symbol.dispose](): void {
    this.#approvalQueue[Symbol.dispose]();
  }

  getScope() {
    return this.#core.getScope();
  }

  async list(options?: DriveListOptions): Promise<Cursor<DriveEntry>> {
    // Only a session that can write has queued copies or uploads to show. The queue is read in a
    // read of its own, never across Drive's answer, which could keep every approval waiting.
    let filesInto: SimulatedListing | undefined = this.#showsQueued
      ? async (folderId, fetch, prove = async shown => shown) => {
        // Most folders have no file waiting to go into them, and their pages read no queue.
        if (pendingFilesInto(folderId, this.#writes.queued()).length === 0) {
          return { page: await fetch(), shown: [] };
        }
        let files = () => this.#writes.waiting(async pending => pendingFilesInto(folderId, pending));
        let ids = (entries: SimulatedEntry[]) => entries.map(({ entry }) => entry.id);
        let before = ids(await files());
        for (let fetched = 1; ; fetched++) {
          let page = await fetch();
          if (page.nextPageToken !== undefined) return { page, shown: [] };
          let after = await files();
          let shown = await prove(after);
          // A file waiting before the page and after the proof of what it shows waited throughout,
          // so neither holds it made. One decided meanwhile may or may not be on the page, or
          // proved, so both are read again, a few times at most: files queued and decided as
          // fast as the page is read would keep this going, and one listing may miss one of them,
          // as one made by anyone else as it is paged may be. A file shown still waits.
          let now = ids(await files());
          if (fetched >= LAST_PAGE_FETCHES || [...before, ...ids(after)].every(id => now.includes(id))) {
            return { page, shown: shown.filter(({ entry }) => now.includes(entry.id)) };
          }
          before = now;
        }
      }
      : undefined;
    return this.#cursor(core => core.list(options, filesInto));
  }

  async search(query: DriveSessionSearchQuery): Promise<Cursor<DriveEntry>> {
    return this.#cursor(core => core.search(query));
  }

  async getEntry(fileId: string): Promise<DriveEntry> {
    let shown = await this.#shown(fileId);
    return "waiting" in shown ? shown.entry : this.#core.getEntry(shown.fileId);
  }

  async openFolder(folderId: string): Promise<GoogleDriveSessionImpl> {
    if (this.#scope.kind !== "folder") outsideScope();
    let id = await this.#fileId(folderId);
    return this.#withQueue(async (queue, core) => {
      let location = await (core as DriveFolderSessionCore).openFolder(id);
      return new GoogleDriveSessionImpl(
        this.#driveApi, this.#docsApi, this.#sheetsApi, this.#slidesApi, this.#convertPdf,
        this.#scope, queue, this.#writes, this.#editors, location, this.#docCopies,
        this.#docRefused,
      );
    });
  }

  /** The Drive folder this session stands on; none for a file binding or the whole account. */
  #folder(): string | undefined {
    return this.#location?.folderIds.at(-1);
  }

  /**
   * What the connection's store keeps of Doc `documentId`, or a copy read in hand for a
   * session built with no storage.
   */
  #docCopiesOf(documentId: string): DriveDocCopies {
    return this.#editors?.docCopies(documentId) ?? this.#docCopies?.(documentId) ??
      inHandDocCopies();
  }

  /**
   * The source of Doc `documentId` for this session: the binding's shared one where it edits
   * files, and otherwise one over the connection's copies, or in hand for a session built
   * with no storage; under the folder the session stands on. Call it only for a file the
   * scope check let this session reach: it makes what the connection keeps of the file.
   */
  #docSource(documentId: string): DocSource {
    let docs = this.#docCopiesOf(documentId);
    let open = (freshness?: DocFreshness) =>
      driveDocSource(this.#docsApi, this.#driveApi, documentId, docs, freshness);
    return docSourceUnder(
      this.#editors ? this.#editors.docsSource(documentId, open) : open(), this.#folder());
  }

  async openGoogleDoc(fileId: string): Promise<GoogleDocReadSession | GoogleDocEditSession> {
    let editors = this.#editors;
    return this.#openNative(fileId, GOOGLE_DOC_MIME_TYPE, "Google Doc",
      (documentId, queue, read, target) => editors
        // Made here, which an open the scope check refuses never reaches.
        ? new GoogleDocEditSessionImpl({
          docsApi: this.#docsApi, driveApi: this.#driveApi, documentId, approvalQueue: queue, read,
          changes: editors.docs(target, queue),
          source: this.#docSource(documentId),
        })
        : new GoogleDocReadSessionImpl(
          this.#docsApi, this.#driveApi, documentId, queue, read,
          this.#docCopiesOf(documentId), this.#folder()));
  }

  async openGoogleSheet(
    fileId: string,
  ): Promise<GoogleSpreadsheetReadSession | GoogleSpreadsheetSession> {
    let editors = this.#editors;
    return this.#openNative(fileId, GOOGLE_SHEET_MIME_TYPE, "Google Sheet",
      (spreadsheetId, queue, read, target) => editors
        ? new GoogleSpreadsheetSessionImpl(
          this.#sheetsApi, spreadsheetId, queue, read, editors.sheets(target, queue))
        : new GoogleSpreadsheetReadSessionImpl(this.#sheetsApi, spreadsheetId, queue, read));
  }

  async openGoogleSlides(
    fileId: string,
  ): Promise<GooglePresentationReadSession | GooglePresentationSession> {
    let editors = this.#editors;
    return this.#openNative(fileId, GOOGLE_SLIDES_MIME_TYPE, "Google Slides presentation",
      (presentationId, queue, read, target) => editors
        ? new GooglePresentationSessionImpl(
          this.#slidesApi, presentationId, queue, read, editors.slides(target, queue))
        : new GooglePresentationReadSessionImpl(this.#slidesApi, presentationId, queue, read));
  }

  async readPdf(fileId: string): Promise<DrivePdfText> {
    let id = await this.#fileId(fileId);
    // A text that reads the file again has those reads authorized as it is read, which may be
    // after this session is disposed, so the text holds a queue of its own until it ends. Any
    // other text needs none, and its queue is let go before it is returned.
    return this.#withQueue(async (queue, core) => {
      let {text, hasText, transcribed, rereads} = await this.#readPdf(core, id);
      let release = () => queue[Symbol.dispose]();
      if (rereads) return {text: releasedAtEnd(text, release), hasText, transcribed};
      release();
      return {text, hasText, transcribed};
    });
  }

  async #readPdf(core: DriveCore, fileId: string): Promise<PdfRead> {
    let id = await core.openNativeFile(fileId, PDF_MIME_TYPE, "PDF");
    let convert = this.#convertPdf;
    if (!convert) throw new Error("PDF reading is not available on this deployment.");
    let converted: PdfRead | undefined;
    // A text may read the file again: whole, to render its pages, or page by page, at places
    // found in the bytes converted. So its reads must all be of that file as it was. A folder
    // binding's re-proofs see the modification time, which must not move from the first one on;
    // a file of another size is refused on any binding. As for readFile(), an account or
    // exact-file binding does not detect a rewrite that kept the size.
    let modifiedTime: string | undefined;
    let read: NativeReadOptions = {
      content: true,
      unchanged: current => {
        modifiedTime ??= current.modifiedTime;
        if (current.modifiedTime !== modifiedTime) throw new Error(FILE_CHANGED);
      },
    };
    // Each of those reads is a content read of its own, made as the text is read: checked against
    // the binding's scope, re-proved on a folder binding, and reported, like the first.
    let readRange: PdfRangeReader = async ({page, offset, length, fileSize}) => {
      let opened: ReadableStream<Uint8Array> | undefined;
      let download = await core.nativeRead(id, PDF_MIME_TYPE, read)(async () => {
        let answer = await this.#driveApi.downloadRange(id, offset, length)
          .catch((error: unknown) => { throw fileReadError(error); });
        opened = answer.content;
        if ((answer.fileSize ?? fileSize) !== fileSize || (answer.length ?? length) < length) {
          throw new Error(FILE_CHANGED);
        }
        return opened;
      }, () => ({
        title: "Read PDF from Google Drive",
        description: page === undefined
          ? `Read Drive file ${id} whole, to render its pages and transcribe them.`
          : `Read page image ${page} of Drive file ${id}, to transcribe it.`,
      })).catch(async (error: unknown) => {
        await opened?.cancel().catch(() => undefined);
        throw error;
      });
      return exactRange(download, length);
    };
    // A refusal to transcribe says what the file's content is like, so it discloses something
    // too and has to be authorized. It rides back as a value so one guarded read covers both
    // outcomes.
    let outcome = await core.nativeRead(id, PDF_MIME_TYPE, read)(async (
    ): Promise<PdfRead | { refusal: TranscriptionRefusal }> => {
      let download = (await this.#driveApi.openDownload(id).catch((error: unknown) => {
        throw lacksFileContentAccess(error) ? new Error(contentAccessMissing("PDFs")) : error;
      })).getReader();
      // The checks after this fetch must cover everything the text is converted from, so a
      // conversion that answers before the download has ended is refused.
      let upload = pdfUpload(download);
      let result = await convert(upload.pdf, readRange).catch((error: unknown) => {
        if (error instanceof TranscriptionRefusal) return { refusal: error };
        throw error;
      });
      if (!("refusal" in result)) converted = result;
      if (!upload.whole()) {
        await download.cancel().catch(() => undefined);
        throw new Error(CONVERSION_FAILED);
      }
      return result;
    }, () => ({
      title: "Read PDF from Google Drive",
      description: `Read the text of Drive file ${id}.`,
    })).catch(async (error: unknown) => {
      // Text refused after its conversion still holds the response open.
      await converted?.text.cancel().catch(() => undefined);
      throw error;
    });
    if ("refusal" in outcome) throw outcome.refusal;
    return outcome;
  }

  async readFile(fileId: string, options: DriveFileReadOptions = {}): Promise<DriveFileBytes> {
    let named = await this.#named(fileId);
    if ("waiting" in named) {
      let { waiting } = named;
      let { entry, content } = waiting;
      // An upload under its own ID reports where it is once, as its bytes are read, which refuses
      // it as any file outside a session that cannot show it. Anything else waiting is first shown
      // as #shown() shows it, which for a copy reports where it goes before its source is read.
      if (content.kind === "upload" && !isPendingId(entry.id)) {
        return this.#readWaiting(entry.id, options,
          stillWaiting => this.#readUpload(waiting, content.file, options, stillWaiting));
      }
    }
    let shown = await this.#shown(fileId, named);
    if (!("waiting" in shown)) return handOver(await this.#openRead(shown.fileId, options));
    let { entry, content } = shown.waiting;
    // A file Drive gives an ID only once it is made holds nothing to read until then.
    if (content.kind === "upload" || isPendingId(entry.id)) throw new Error(FILE_WAITING);
    if (content.kind === "export") {
      throw new Error(exportCopyWaiting(content.sourceId, content.format));
    }
    return this.#readWaiting(entry.id, options, stillWaiting =>
      this.#openRead(content.sourceId, options, { id: entry.id, stillWaiting }));
  }

  /**
   * Reads waiting file `fileId` with `open`, which opens what it would hold and, before it hands
   * that over, and before it reports a read of Drive, calls the `stillWaiting` it is given, which
   * names `fileId` again ({@link #named}) and throws once it no longer waits. An approval may have
   * made it while `open` opened, or sent it with Drive's answer lost, and what `open` opened
   * changed since, or a decision may have dropped the bytes an upload holds, so that its bytes, or
   * its failure, say nothing of the file: then it is read, and reported, as Drive has it, which
   * refuses it if it was never made. The queue is read only once Drive has answered, never across
   * its answer, which could keep every approval waiting; and what `open` opened is handed over
   * only after, since the check waits out any decision in progress, which its stream's idle wait
   * must not count.
   */
  async #readWaiting(
    fileId: string, options: DriveFileReadOptions,
    open: (stillWaiting: () => Promise<void>) => Promise<OpenedFileRead>,
  ): Promise<DriveFileBytes> {
    let [outcome] = await Promise.allSettled([open(() => this.#stillWaiting(fileId))]);
    if (outcome.status === "fulfilled") return handOver(outcome.value);
    let named = await this.#named(fileId);
    if ("waiting" in named) throw outcome.reason;
    return handOver(await this.#openRead(named.fileId, options));
  }

  /** Throws once `fileId` no longer names a waiting write ({@link #named}). */
  async #stillWaiting(fileId: string): Promise<void> {
    if (!("waiting" in await this.#named(fileId))) throw new Error(FILE_CHANGED);
  }

  /**
   * Opens a read of the bytes upload `waiting` holds, which the file it makes will hold, given up
   * when `stillWaiting` throws.
   */
  async #readUpload(
    waiting: SimulatedEntry, file: ActionFileReference, options: DriveFileReadOptions,
    stillWaiting: () => Promise<void>,
  ): Promise<OpenedFileRead> {
    let range = fileReadRange(options);
    let { entry } = waiting;
    let { offset } = range;
    let length = Math.max(0, Math.min(range.length, file.size - offset));
    // Once the read's last check has passed, so that a read of an upload decided meanwhile, as a
    // folder binding proves its path, reports nothing.
    await this.#core.authorizeSimulated(waiting, "Read file from Google Drive",
      `Read ${length} bytes of ${entry.id}, an upload into folder ${entry.parentId} waiting for ` +
      `approval, from byte ${offset}.`, undefined, stillWaiting);
    // Told only once the read is authorized, since it tells the upload's size.
    if (offset > file.size) {
      throw new Error(
        `offset ${offset} is past the end of the Drive file, which is ${file.size} bytes long.`);
    }
    // As for a Drive file, its idle wait starts only once it is handed over, so one spent checking
    // that the upload still waits is not counted against it.
    let source = length === 0 ? undefined
      : fromByte(await this.#writes.uploads.readStream(file), offset);
    await stillWaiting().catch(async (error: unknown) => {
      await source?.cancel().catch(() => undefined);
      throw error;
    });
    return {
      mimeType: entry.mimeType, size: file.size, modifiedTime: entry.modifiedTime, offset, length,
      ...(source ? { source } : {}),
    };
  }

  /**
   * Opens a read of Drive file `fileId`, or, given `copy`, of the bytes the copy it is waiting for
   * would hold, for {@link handOver} to hand over: reported only while `copy` still waits.
   */
  async #openRead(
    fileId: string, options: DriveFileReadOptions,
    copy?: { id: string; stillWaiting: () => Promise<void> },
  ): Promise<OpenedFileRead> {
    let range = fileReadRange(options);
    // The stream needs no queue of its own, so this reads through the session's, as getEntry.
    let core = this.#core;
    let file = await core.openFile(fileId, "file");
    let {mimeType, size, modifiedTime} = downloadableFile(file);
    let {offset} = range;
    if (offset > size) {
      throw new Error(
        `offset ${offset} is past the end of the Drive file, which is ${size} bytes long.`);
    }
    let length = Math.min(range.length, size - offset);
    let opened: ReadableStream<Uint8Array> | undefined;
    // The fetch ends once Drive begins its answer, with none of it read or held here. A folder
    // binding's re-proof after it shows the file was still the folder's as that answer began, and
    // the stream carries only that answer; a move or rewrite later in it is not looked for, on
    // the understanding (unchecked) that Drive answers a download from one revision. The
    // re-proof re-reads the file's metadata anyway, so a folder binding also refuses a rewrite
    // that kept the size: its modification time moved.
    let download = await core.nativeRead(file.id, mimeType, {
      content: true,
      unchanged: current => {
        if (current.modifiedTime !== file.modifiedTime) throw new Error(FILE_CHANGED);
      },
      // Once the read's last check has passed, so that a download given up for the copy decided
      // meanwhile reports nothing.
      ...(copy ? { beforeReport: copy.stillWaiting } : {}),
    })(async () => {
      if (length === 0) return undefined;
      let answer = await this.#driveApi.downloadRange(file.id, offset, length)
        .catch((error: unknown) => { throw fileReadError(error); });
      opened = answer.content;
      // Another size, or a range that ends inside the file, means bytes from another revision
      // than the one described.
      if ((answer.fileSize ?? size) !== size || (answer.length ?? length) < length) {
        throw new Error(FILE_CHANGED);
      }
      return opened;
    }, () => ({
      title: "Read file from Google Drive",
      description: `Read ${length} bytes of Drive file ${file.id}, from byte ${offset}` +
        (copy === undefined ? "." : `, for ${copy.id}, a copy of it waiting for approval.`),
    })).catch(async (error: unknown) => {
      // A read refused after Drive began its answer still holds the download open.
      await opened?.cancel().catch(() => undefined);
      throw error;
    });
    // Its idle wait starts only once it is handed over, so one spent on authorization, or on
    // checking that a copy still waits, is not counted against it.
    return {mimeType, size, modifiedTime, offset, length, ...(download ? {source: download} : {})};
  }

  async exportFile(fileId: string, format: DriveExportFormat): Promise<DriveExport> {
    let id = await this.#fileId(fileId);
    // As readFile(): the stream needs no queue of its own.
    let core = this.#core;
    let file = await core.openFile(id, "file");
    let {nativeMimeType, mimeType} = exportMimeType(file, format);
    this.#refuseEditsWaiting(file.id, EXPORT_EDITS_WAITING);
    let modifiedTime = driveModifiedTime(file);
    let opened: ReadableStream<Uint8Array> | undefined;
    // An export is the file's content, so it needs leave to download as readFile() does, and a
    // folder binding refuses one of a file that changed since it was opened, as readFile() does.
    let outcome = await core.nativeRead(file.id, nativeMimeType, {
      content: true,
      unchanged: current => {
        if (current.modifiedTime !== file.modifiedTime) throw new Error(FILE_CHANGED);
      },
    })(async (): Promise<{ content: ReadableStream<Uint8Array> } | { refusal: Error }> => {
      // Asked again as Drive is asked for the export: a folder binding has proved the file again
      // with Drive requests since, in which time another call may have queued an edit to it.
      this.#refuseEditsWaiting(file.id, EXPORT_EDITS_WAITING);
      try {
        opened = await this.#driveApi.openExport(file.id, mimeType);
      } catch (error) {
        // How large the export is is a fact about the file's content, so Google's refusal of its
        // size is said only once the read is authorized, as the export itself would be.
        if (exportTooLarge(error)) return { refusal: new Error(EXPORT_TOO_LARGE) };
        throw fileExportError(error);
      }
      return { content: opened };
    }, () => ({
      title: "Export file from Google Drive",
      description: `Export Drive file ${file.id} as ${format}.`,
    })).catch(async (error: unknown) => {
      await opened?.cancel().catch(() => undefined);
      throw error;
    });
    if ("refusal" in outcome) throw outcome.refusal;
    return {mimeType, modifiedTime, content: idleTimed(outcome.content)};
  }

  /**
   * Refuses an export or a copy of `fileId` with `message` while edits this binding queued to it
   * still wait. The queue is read as it stands, not after an approval that is running, which may
   * be of any other file.
   */
  #refuseEditsWaiting(fileId: string, message: string): void {
    // A read-only binding's reads show no queued edit, even of edits queued before the deployment
    // kept Drive read-only, so its export or copy is the file as they read it.
    if (this.#writes.access !== "write") return;
    let refused = editsWaiting(fileId, this.#writes.queued(), message);
    if (refused !== undefined) throw new Error(refused);
  }

  async listComments(fileId: string): Promise<Cursor<DriveComment>> {
    let named = await this.#fileId(fileId);
    return this.#withQueue(async (queue, core) => {
      let { fileId: id } = await core.commentTarget(named);
      await core.requireCommentable(id);
      let pager = core.commentPager(id, fetch => this.#writes.undecided(async pending => {
        let { comments, nextPageToken } = await fetch().catch((error: unknown) => {
          throw lacksFileContentAccess(error) ? new Error(COMMENTS_ACCESS_MISSING) : error;
        });
        return {
          ...overlayPending(id, comments.map(toDriveComment), pending, nextPageToken === undefined),
          ...(nextPageToken ? { nextPageToken } : {}),
        };
      }));
      return new RpcCursor(pager, queue);
    });
  }

  async comment(
    fileId: string, text: string, options: DriveCommentOptions = {},
  ): Promise<DriveComment> {
    await this.#requireWritable();
    let { quote, tabId } = options;
    if (tabId !== undefined && quote === undefined) {
      throw new Error("tabId names the tab a quote is in; pass the quote too.");
    }
    let queued = await this.#queueComment(fileId, "createComment", async (target, base) => {
      if (quote === undefined) return { ...base, content: composeComment(text) };
      // Checked before the Doc is read; a comment attached through Docs has the Docs limit.
      let content = composeComment(text, true);
      let quoted = requireQuote(quote);
      return {
        ...base, content, anchor: { tabId: await this.#quotedTab(target, quoted, tabId), text: quoted },
      };
    });
    return pendingComment(queued.id, queued.payload);
  }

  async suggestEdit(
    fileId: string, oldText: string, newText: string, options: DriveSuggestEditOptions = {},
  ): Promise<DocSuggestion> {
    await this.#requireWritable();
    let { note, tabId } = options;
    let queued = await this.#queueComment(fileId, "suggestEdit", async (target, base) => {
      let checked = checkSuggestion(oldText, newText, note);
      return {
        ...base, tabId: await this.#quotedTab(target, checked.oldText, tabId, true), ...checked,
      };
    });
    return pendingSuggestion(queued.id, queued.payload);
  }

  async reply(fileId: string, commentId: string, text: string): Promise<DriveCommentReply> {
    await this.#requireWritable();
    await this.#requirePostedCommentId(commentId);
    let queued = await this.#queueComment(fileId, "createReply", async (target, base) => {
      let content = composeReply(text);
      // Before Drive is asked for the comment, so that a resolve applied meanwhile is seen there.
      if (await this.#resolvePending(target.fileId, commentId)) {
        throw new Error(REPLY_RESOLVE_PENDING);
      }
      let comment = await this.#liveComment(target.fileId, commentId);
      return {
        ...base, commentId, content, parent: await commentParent(comment),
        // Drive reopens a resolved comment that is replied to.
        ...(comment.resolved ? { reopens: true as const } : {}),
      };
    });
    return pendingReply(queued.id, { kind: "createReply", payload: queued.payload });
  }

  async resolve(fileId: string, commentId: string, text?: string): Promise<DriveCommentReply> {
    await this.#requireWritable();
    await this.#requirePostedCommentId(commentId);
    let queued = await this.#queueComment(fileId, "resolveComment", async (target, base) => {
      let content = composeResolve(text);
      if (await this.#resolvePending(target.fileId, commentId)) throw new Error(RESOLVE_PENDING);
      let comment = await this.#liveComment(target.fileId, commentId);
      // Drive would add another resolve reply to a resolved comment.
      if (comment.resolved) throw new Error(ALREADY_RESOLVED);
      return {
        ...base, commentId, ...(content === undefined ? {} : { content }),
        parent: await commentParent(comment),
      };
    });
    return pendingReply(queued.id, { kind: "resolveComment", payload: queued.payload });
  }

  async listAccess(fileId: string): Promise<DriveAccess[]> {
    this.#refuseThroughShortcut();
    // A listing is a read, and each refusal speaks of changes, so it is said what the two share.
    let refused = await this.#writes.writeRefusal();
    if (refused !== undefined) throw new Error(`${LISTING_TAKES_WRITES} ${refused}`);
    let actor = await this.#writes.actor();
    let { target } = await this.#sharing(await this.#fileId(fileId));
    let id = target.fileId;
    let entries = await this.#writes.undecided(async pending => overlayPendingAccess(
      id, toAccessEntries(await this.#permissions(target), actor.permissionId), pending));
    await this.#core.authorizeAccessList(target, entries.length);
    return entries;
  }

  async share(
    fileId: string, grantee: DriveGrantee, role: DriveShareRole, options?: DriveShareOptions,
  ): Promise<DriveAccess> {
    await this.#requireWritable();
    let checked = checkShare(grantee, options);
    let actor = await this.#writes.actor();
    let { target, base } = await this.#sharing(await this.#fileId(fileId));
    await this.#refuseBehindMove(target);
    let id = target.fileId;
    await this.#refuseQueued(pending =>
      hasPendingShare(id, checked.grantee, pending) ? SHARE_PENDING : undefined);
    let permissions = await this.#permissions(target);
    // Asked again with the list in hand, so that no refusal names access a listing leaves out.
    let plan = await this.#writes.undecided(async pending =>
      planShare(id, permissions, actor, checked.grantee, role, pending));
    let payload = { ...base, ...checked, role, ...plan };
    let actionId = await this.#writes.submit(
      this.#approvalQueue, "createPermission", payload, actorFence(actor));
    return pendingAccess(actionId, payload);
  }

  async updateAccess(
    fileId: string, access: string | DriveGrantee, role: DriveShareRole,
  ): Promise<DriveAccess> {
    let { payload, actor, permissions } = await this.#prepareChange(
      fileId, access, "change", (listed, as, named) => planUpdate(listed, as, named, role));
    // The entry a listing shows for it while it waits: the one given on the file, at the new role.
    let entry = toAccessEntries(permissions, actor.permissionId)
      .find(listed => !listed.inherited && listed.id === payload.permissionId);
    if (!entry) throw new Error("That access was not found on this file.");
    await this.#writes.submit(
      this.#approvalQueue, "updatePermission", payload, actorFence(actor));
    return { ...entry, role, pending: true };
  }

  async unshare(fileId: string, access: string | DriveGrantee): Promise<void> {
    let { payload, actor } = await this.#prepareChange(fileId, access, "remove", planUnshare);
    await this.#writes.submit(
      this.#approvalQueue, "deletePermission", payload, actorFence(actor));
  }

  async move(fileId: string, folderId: string): Promise<void> {
    // Said before the write refusal, whose URL on a read-only file binding could not move either.
    if (this.#scope.kind === "file") throw new Error(MOVE_SINGLE_FILE);
    this.#refuseThroughShortcut();
    let refused = await this.#writes.writeRefusal();
    if (refused !== undefined) {
      // Only an all-of-Drive binding's read-only refusal names a connection that cannot move.
      throw new Error(refused === readOnlyRefusal({ kind: "account" })
        ? `${MOVE_NEEDS_A_FOLDER} ${refused}` : refused);
    }
    let [source, destination] = [await this.#fileId(fileId), await this.#fileId(folderId)];
    if (destination === source) throw new Error(MOVE_INTO_ITSELF);
    let actor = await this.#writes.actor();
    let target = await this.#core.moveTarget(source, destination);
    await this.#refuseQueued(pending => {
      if (hasPendingMove([target.fileId], pending)) return MOVE_PENDING;
      // A folder binding proves the move again at approval along the saved path, and the
      // destination as a child of the source, so a move of either would leave it unprovable.
      if (!target.folderIds) return undefined;
      if (hasPendingMove(target.folderIds, pending)) return MOVE_WAITING;
      return hasPendingMove([target.toFolderId], pending) ? MOVE_DESTINATION_WAITING : undefined;
    });
    await this.#writes.submit(this.#approvalQueue, "moveFile", {
      fileId: target.fileId,
      fileName: shownFileName(target.name),
      ...(target.isFolder ? { isFolder: true as const } : {}),
      fromFolderId: target.fromFolderId,
      toFolderId: target.toFolderId,
      ...(target.toName === undefined ? {} : { toName: shownFileName(target.toName) }),
      ...(target.fromName === undefined ? {} : { fromName: shownFileName(target.fromName) }),
      ...(target.fromMyDrive ? { fromMyDrive: true as const } : {}),
      ...(target.toMyDrive ? { toMyDrive: true as const } : {}),
      ...(target.folderIds ? { folderIds: target.folderIds } : {}),
    }, actorFence(actor));
  }

  async rename(fileId: string, name: string): Promise<void> {
    await this.#requireWritable();
    let toName = newFileName(name);
    // A move waiting for a folder on the saved path, which says nothing of the file, is refused
    // before the file is read and reported.
    let path = this.#core.pathFolderIds;
    if (path) {
      await this.#refuseQueued(pending => hasPendingMove(path, pending) ? MOVE_WAITING : undefined);
    }
    // The file is read for the card as the account connected now; the rename is not fenced to it.
    await this.#writes.useStoredToken();
    let target = await this.#core.renameTarget(await this.#fileId(fileId));
    if (target.trashed) throw new Error(RENAME_TRASHED);
    if (target.name === toName) throw new Error(RENAME_SAME_NAME);
    // A write waiting for this file was reported with it when it was queued. The path is asked
    // again, for a move of one of its folders queued while the file was read.
    await this.#refuseQueued(pending => {
      if (path && hasPendingMove([...path, target.fileId], pending)) return MOVE_WAITING;
      return hasPendingRename(target.fileId, pending) ? RENAME_PENDING : undefined;
    });
    await this.#writes.submit(this.#approvalQueue, "renameFile", {
      fileId: target.fileId,
      ...(target.folderIds ? { folderIds: target.folderIds } : {}),
      ...(target.self ? { self: true as const } : {}),
      ...(target.isFolder ? { isFolder: true as const } : {}),
      fromName: target.name,
      toName,
    });
  }

  async copyFile(fileId: string, options: DriveCopyOptions = {}): Promise<DriveEntry> {
    // Said before the write refusal, whose URL on a read-only file binding could not copy either.
    if (this.#scope.kind === "file") throw new Error(COPY_SINGLE_FILE);
    await this.#requireWritable();
    requireCopyOptions(options);
    let source = await this.#fileId(fileId);
    let folderId = options.folderId === undefined ? undefined : await this.#fileId(options.folderId);
    let actor = await this.#writes.actor();
    let target = await this.#core.copyTarget(source, folderId);
    this.#refuseEditsWaiting(target.fileId, COPY_EDITS_WAITING);
    let { folderIds } = target;
    if (folderIds) {
      // As for a move: a folder binding proves the copy again at approval along the saved path,
      // and the destination from there, so a move of any of them would leave it unprovable.
      await this.#refuseQueued(pending => {
        if (hasPendingMove([...folderIds, target.fileId], pending)) return MOVE_WAITING;
        return hasPendingMove([target.toFolderId], pending) ? MOVE_DESTINATION_WAITING : undefined;
      });
    }
    let plan = planCopy(target, options);
    if (plan.kind === "copyNative" && plan.convertTo !== undefined) {
      let refused = await importLimitRefusal(
        this.#driveApi, target.size, plan.mimeType, target.fileId);
      if (refused !== undefined) throw new Error(refused);
    }
    let base = {
      fileId: target.fileId,
      fileName: shownFileName(target.name),
      name: plan.name,
      mimeType: plan.mimeType,
      ...destinationPayload(target),
      queuedAt: new Date().toISOString(),
    };
    if (plan.kind === "copyFile") {
      let payload = {
        ...base, copyId: await this.#driveApi.generateFileId(),
        ...(target.size === undefined ? {} : { size: target.size }),
      };
      let id = await this.#writes.submit(
        this.#approvalQueue, "copyFile", payload, actorFence(actor));
      return simulatedCopy({ id, action: { kind: "copyFile", payload } }).entry;
    }
    if (plan.kind === "exportCopy") {
      let payload = { ...base, copyId: await this.#driveApi.generateFileId(), format: plan.format };
      // Asked as the copy is queued rather than as it was planned: an edit queued meanwhile, such
      // as while its ID was reserved, would wait ahead of it.
      let id = await this.#writes.submit(
        this.#approvalQueue, "exportCopy", payload, actorFence(actor),
        pending => editsWaiting(target.fileId, pending, COPY_EDITS_WAITING));
      return simulatedCopy({ id, action: { kind: "exportCopy", payload } }).entry;
    }
    let payload = {
      ...base, token: generateToken(),
      ...(plan.convertTo === undefined ? {} : { convertTo: plan.convertTo }),
    };
    // A conversion into a Google Sheet runs formulas nothing checks, so no rule applies it.
    let kind = plan.convertTo === "spreadsheet" ? "copyNativeSheet" as const : "copyNative" as const;
    let id = await this.#writes.submit(this.#approvalQueue, kind, payload, actorFence(actor));
    return simulatedCopy({ id, action: { kind, payload } }).entry;
  }

  async uploadFile(
    name: string, content: string | Uint8Array | ReadableStream<Uint8Array>,
    options: DriveUploadOptions = {},
  ): Promise<DriveEntry> {
    let file: ActionFileReference | undefined;
    try {
      requireUploadOptions(name, options);
      let bytes = uploadBytes(content);
      let conversion = options.convertTo === undefined ? undefined : uploadConversion(
        name, uploadContentType(name, content, options.mimeType), options.convertTo);
      let fileName = conversion?.name ?? name;
      // Said before the write refusal, whose URL on a read-only file binding could not upload either.
      if (this.#scope.kind === "file") throw new Error(UPLOAD_SINGLE_FILE);
      await this.#requireWritable();
      let folderId = options.folderId === undefined ? undefined : await this.#fileId(options.folderId);
      let actor = await this.#writes.actor();
      let target = await this.#core.uploadTarget(folderId, fileName);
      let { folderIds } = target;
      let refusal = (pending: readonly QueuedWrite[]) => {
        // As for a copy: a folder binding proves the folder again at approval along the saved path.
        if (folderIds && hasPendingMove(folderIds, pending)) return MOVE_WAITING;
        if (folderIds && hasPendingMove([target.toFolderId], pending)) return MOVE_DESTINATION_WAITING;
        return pendingNameInto(target.toFolderId, fileName, pending) ? NAME_WAITING : undefined;
      };
      await this.#refuseQueued(refusal);
      let replacing = replacedFile(target.named, options.overwrite, conversion?.name);
      let replaced = replacing &&
        replacedVersion(await this.#driveApi.getContentVersion(replacing.id));
      let contentType = uploadContentType(name, content, options.mimeType, replacing?.mimeType);
      file = await captureUpload(this.#writes.uploads, bytes);
      let deadline = AbortSignal.timeout(HELD_UPLOAD_READ_MAX_MS);
      if (conversion) {
        requireConvertible(file);
        let refused = await importLimitRefusal(
          this.#driveApi, file.size, conversion.mimeType, undefined, deadline);
        if (refused !== undefined) throw new Error(refused);
      }
      let base = {
        name: fileName, contentType, file,
        ...destinationPayload(target),
        queuedAt: new Date().toISOString(),
      };
      let action: DriveUploadAction = replacing && replaced
        ? { kind: "replaceFile", payload: { ...base, fileId: replacing.id, replaced } }
        : options.convertTo !== undefined
          ? {
            // A conversion into a Google Sheet runs formulas nothing checks, so no rule applies it.
            kind: options.convertTo === "spreadsheet" ? "uploadConvertedSheet" : "uploadConverted",
            payload: { ...base, convertTo: options.convertTo, token: generateToken() },
          }
          : { kind: "uploadFile", payload: { ...base, fileId: await this.#driveApi.generateFileId(deadline) } };
      // Asked again as it is queued: reading the bytes and reserving an ID take time, in which
      // another call may have queued the same name.
      let id = await this.#writes.submit(
        this.#approvalQueue, action.kind, action.payload, actorFence(actor), refusal);
      return uploadEntry({ id, action });
    } catch (error) {
      // Nothing waits, so nothing is to keep the bytes once the call lets them go; a stream not
      // yet read is let go.
      if (file) this.#writes.uploads.delete(file);
      else if (content instanceof ReadableStream) void content.cancel(error).catch(() => {});
      throw error;
    } finally {
      // The upload's record keeps the bytes from a sweep from here; a failed call's go with the hold.
      if (file) this.#writes.uploads.release(file);
    }
  }

  /**
   * What `fileId` names among the copies and uploads this binding queued: one an approval can
   * still make, with what it shows; the file a native copy or a converted upload made, which
   * `pending:<n>` names from then on, marked `made` for {@link #shown} to prove; or, for any other
   * ID, that ID. A `pending:` ID that names no copy or upload is refused, as is one of a copy or an
   * upload that waits on a session that cannot write ({@link #showsQueued}) or that this session
   * could not show, both at once: only one this session could show waits for an approval that is
   * running, which might make it, so that none says by its timing that a copy or an upload waits
   * elsewhere.
   * A copy, an exported copy or an upload under a reserved ID that waits after a send whose answer
   * was lost is the file Drive holds under that ID, if it holds one: what the action would make
   * of it, the file a copy copies or an export exports as it is now, or the bytes an upload keeps,
   * is no longer that file.
   */
  async #named(
    fileId: string,
  ): Promise<{ waiting: SimulatedEntry } | { fileId: string; made?: true }> {
    if (isPendingId(fileId)) {
      let actionId = pendingActionId(fileId);
      if (actionId === undefined) namesNoFile();
      // A file once made is known at once, with no approval that is running to wait for.
      let made = this.#writes.madeFile(actionId);
      if (made !== undefined) return { fileId: made, made: true };
      // A session that cannot write shows nothing queued as if made, even what was queued before
      // the deployment kept Drive read-only.
      if (!this.#showsQueued) namesNoFile();
      // Read in the same tick as the made file, which an approval records before it settles the
      // copy or upload, so one found in neither was rejected or never queued.
      let queued = waitingFile(actionId, this.#writes.queued());
      if (!queued || !this.#core.shows(queued)) namesNoFile();
      return this.#writes.waiting(async pending => {
        let made = this.#writes.madeFile(actionId);
        if (made !== undefined) return { fileId: made, made: true };
        let waiting = waitingFile(actionId, pending);
        return waiting ? { waiting } : namesNoFile();
      });
    }
    // Nor does it show a waiting copy or upload under its own ID, so it reads no queue.
    if (!this.#showsQueued) return { fileId };
    // Most IDs are no queued copy's or upload's, and need not wait for an approval that is
    // running, which may be of any other file. One that is waits for it, so as to show the file
    // if it makes it.
    if (pendingFile(fileId, this.#writes.queued()) === undefined) return { fileId };
    let settled = await this.#writes.waiting(async pending => {
      let waiting = pendingFile(fileId, pending);
      return waiting && { waiting, sent: this.#writes.attempted(waiting.actionId) };
    });
    if (!settled) return { fileId };
    if (!settled.sent) return { waiting: settled.waiting };
    // Asked of Drive outside the gate, since Drive's answer could keep every approval waiting; the
    // queue is read again once it answers, so that a copy or an upload decided meanwhile no longer
    // waits.
    if (await this.#core.holds(fileId)) return { fileId };
    let waiting = await this.#writes.waiting(async pending => pendingFile(fileId, pending));
    return waiting ? { waiting } : { fileId };
  }

  /**
   * Whether this session shows what the binding queued as if made: only one that can write, which
   * one the deployment keeps read-only, a read-only binding, and a folder opened through a
   * shortcut cannot. The binding can no longer make a copy or an upload into a folder that left
   * its tree, which a shortcut may still reach.
   */
  get #showsQueued(): boolean {
    return this.#writes.access === "write" && !this.#location?.shortcuts;
  }

  /**
   * {@link #named}, with a waiting copy's or upload's entry as this session shows it, which reports
   * where it is before anything says it waits: on a folder binding only in the folder it goes
   * into, and for a copy or an export only while its file is still there. One the session cannot
   * show is refused as an ID that names nothing here is, a `pending:` ID with
   * {@link NAMES_NO_FILE} and a reserved one as any file outside the session, so that no session
   * learns of a copy or an upload queued outside it. That proof reads Drive while the copy or
   * upload may be decided, so `fileId` is named again once it has passed, before the entry is
   * reported, and again if it fails: one no longer waiting is answered as what it names now. So is
   * the file a native copy or a converted upload made, which its sequential `pending:<n>` names
   * only where this session reaches that file: elsewhere it names no file here, as an ID never
   * issued does, so that no session learns of one made outside it, nor that one made in it has
   * left. That costs a Drive read an ID never issued does not; and a file that moves between it
   * and the call's own read is answered as outside. `named` is what {@link #named} answered for
   * `fileId`, when the caller has it.
   */
  async #shown(
    fileId: string, named?: { waiting: SimulatedEntry } | { fileId: string; made?: true },
  ): Promise<{ waiting: SimulatedEntry; entry: DriveEntry } | { fileId: string }> {
    named ??= await this.#named(fileId);
    if ("waiting" in named) {
      let { waiting } = named;
      let refuse = isPendingId(fileId) ? namesNoFile : outsideScope;
      let [proof] = await Promise.allSettled(
        [this.#core.simulatedEntry(waiting, refuse, () => this.#stillWaiting(fileId))]);
      if (proof.status === "fulfilled") return { waiting, entry: proof.value };
      named = await this.#named(fileId);
      if ("waiting" in named) throw proof.reason;
    }
    if (named.made) await this.#core.requireReach(named.fileId, namesNoFile);
    return { fileId: named.fileId };
  }

  /**
   * The Drive file `fileId` names, refused while it is a copy or an upload this session shows
   * waiting.
   */
  async #fileId(fileId: string): Promise<string> {
    let shown = await this.#shown(fileId);
    if ("waiting" in shown) throw new Error(FILE_WAITING);
    return shown.fileId;
  }

  /**
   * Refuses a write this binding may not make: one in a folder opened through a shortcut, or one
   * `writeRefusal()` refuses because the deployment keeps Google Drive read-only, the binding is
   * read-only, or its account does not allow changes.
   */
  async #requireWritable(): Promise<void> {
    this.#refuseThroughShortcut();
    let refused = await this.#writes.writeRefusal();
    if (refused !== undefined) throw new Error(refused);
  }

  /**
   * Refuses a write, or a listing of who has access, in a folder opened through a shortcut, before
   * any refusal that asks for more access, which could not make it writable. A
   * write's proof at approval, along the saved path alone, would refuse it anyway; a listing
   * proves the positioned folder as a sharing target and would not.
   */
  #refuseThroughShortcut(): void {
    if (this.#location?.shortcuts) throw new Error(THROUGH_SHORTCUT);
  }

  /**
   * Refuses a comment ID that is not one Drive gave: a `pending:` ID, by whether its comment still
   * awaits approval in this binding's queue, or anything that is not a comment ID at all.
   */
  async #requirePostedCommentId(commentId: string): Promise<void> {
    if (isPendingId(commentId)) {
      throw new Error(await this.#writes.undecided(
        async pending => pendingCommentRefusal(commentId, pending)));
    }
    if (!isDriveCommentId(commentId)) throw new Error("Not a Google Drive comment ID.");
  }

  /**
   * Whether this binding has a resolve of the comment that an approval can still apply: one
   * awaiting a decision, or one an interrupted approval left to the next.
   */
  #resolvePending(fileId: string, commentId: string): Promise<boolean> {
    return this.#writes.waiting(async pending => hasPendingResolve(fileId, commentId, pending));
  }

  /**
   * Throws the refusal `ask` answers from the writes this binding has waiting, if it answers one:
   * those still to be decided, and those an interrupted approval left to be applied by the next.
   * The read gate is held across no request.
   */
  async #refuseQueued(ask: (pending: readonly QueuedWrite[]) => string | undefined): Promise<void> {
    let refused = await this.#writes.waiting(async pending => ask(pending));
    if (refused !== undefined) throw new Error(refused);
  }

  /** The scope proof, the sharing check and the base payload every sharing call shares. */
  async #sharing(fileId: string): Promise<{
    target: DriveWriteTarget; base: DriveWriteTargetPayload & { isFolder?: true };
  }> {
    let core = this.#core;
    let target = await core.sharingTarget(fileId);
    await core.requireShareable(target.fileId);
    return {
      target,
      base: {
        fileId: target.fileId,
        fileName: shownFileName(target.name),
        ...(target.folderIds ? { folderIds: target.folderIds } : {}),
        ...(target.self ? { self: true as const } : {}),
        ...(target.isFolder ? { isFolder: true as const } : {}),
      },
    };
  }

  /**
   * The permissions of a sharing target, read after its scope proof. A folder binding proves the
   * target again after the read, as it does after every other read of a child: a file moved out
   * of the folder meanwhile lists the sharing of where it went, which this binding does not reach.
   */
  async #permissions(target: DriveWriteTarget): Promise<DrivePermissionRecord[]> {
    let permissions = await readPermissions(this.#driveApi, target.fileId);
    await this.#core.revalidateSharingTarget(target);
    return permissions;
  }

  /**
   * Refuses a write on a folder binding while a move waits for anything its proof at approval
   * rests on: its file, or a folder of the saved path to it.
   */
  async #refuseBehindMove(target: { fileId: string; folderIds?: readonly string[] }): Promise<void> {
    // An account or file binding proves no path.
    let { fileId, folderIds } = target;
    if (!folderIds) return;
    await this.#refuseQueued(pending =>
      hasPendingMove([...folderIds, fileId], pending) ? MOVE_WAITING : undefined);
  }

  /** Access to `fileId` named by a string or a grantee, checked before Google is asked anything. */
  async #namedAccess(
    fileId: string, access: string | DriveGrantee, call: "change" | "remove",
  ): Promise<string | DriveGrantee> {
    if (typeof access === "string" && isPendingId(access)) {
      throw new Error(await this.#writes.undecided(
        async pending => pendingAccessRefusal(fileId, access, pending, call)));
    }
    return checkAccessName(access);
  }

  /**
   * Everything a role change and a removal do before they are queued: the write refusal, the
   * access named, the account's identity, the scope proof and the sharing check, what this binding
   * already has waiting, and the file's permissions, which `plan` holds the request against.
   */
  async #prepareChange<P extends { permissionId: string }>(
    fileId: string, access: string | DriveGrantee, call: "change" | "remove",
    plan: (
      permissions: DrivePermissionRecord[], actor: DriveActor, access: string | DriveGrantee,
    ) => P,
  ): Promise<{
    payload: DriveWriteTargetPayload & { isFolder?: true } & P;
    actor: DriveActor;
    permissions: DrivePermissionRecord[];
  }> {
    await this.#requireWritable();
    let resolved = await this.#fileId(fileId);
    let named = await this.#namedAccess(resolved, access, call);
    let actor = await this.#writes.actor();
    let { target, base } = await this.#sharing(resolved);
    await this.#refuseBehindMove(target);
    let id = target.fileId;
    await this.#refuseQueued(pending => {
      if (typeof named === "string") {
        return hasPendingChange(id, named, pending) ? CHANGE_PENDING : undefined;
      }
      // Access that is not given yet takes no change: the user withdraws it by rejecting it.
      if (!hasPendingShare(id, named, pending)) return undefined;
      return call === "change" ? ACCESS_WAITING_CHANGE : ACCESS_WAITING_REMOVE;
    });
    let permissions = await this.#permissions(target);
    let planned = plan(permissions, actor, named);
    if (typeof named !== "string") {
      // A grantee names its access only once the list is read.
      await this.#refuseQueued(pending =>
        hasPendingChange(id, planned.permissionId, pending) ? CHANGE_PENDING : undefined);
    }
    return { payload: { ...base, ...planned }, actor, permissions };
  }

  /**
   * Checks and queues one comment write: the file is in scope and is not a folder, the connected
   * account can comment on it and no move waits for it, all before `prepare` builds the payload,
   * and nothing is queued until it has.
   */
  async #queueComment<K extends keyof DriveCommentActions>(
    fileId: string,
    kind: K,
    prepare: (target: DriveWriteTarget, base: CommentTargetPayload) => Promise<DriveActions[K]>,
  ): Promise<{ id: number; payload: DriveActions[K] }> {
    let core = this.#core;
    let target = await core.commentTarget(await this.#fileId(fileId));
    // Before the account is asked whether it can comment: of a folder, Drive says it can.
    if (target.isFolder) throw new Error(FOLDER_COMMENT_REFUSED);
    await core.requireCommentable(target.fileId);
    await this.#refuseBehindMove(target);
    let payload = await prepare(target, {
      fileId: target.fileId,
      fileName: shownFileName(target.name),
      ...(target.folderIds ? { folderIds: target.folderIds } : {}),
      queuedAt: new Date().toISOString(),
    });
    let id = await this.#writes.submit(this.#approvalQueue, kind, payload);
    return { id, payload };
  }

  /**
   * The ID of the tab of a Google Doc in which `quote` occurs exactly once; with `wholeChips`, as
   * for text a suggestion replaces, refused when it takes in part of a chip. The text is read
   * from the connection's stored copy of the Doc, a run at a time, and the Doc is fetched, and
   * kept once the read is authorized, only where no copy is fresh. Reading the Doc is a
   * content read, authorized as one.
   */
  async #quotedTab(
    target: DriveWriteTarget, quote: string, tabId: string | undefined, wholeChips = false,
  ): Promise<string> {
    if (target.mimeType !== GOOGLE_DOC_MIME_TYPE) {
      throw new Error("Quoting and suggested edits work only on Google Docs.");
    }
    let documentId = target.fileId;
    let source = this.#docSource(documentId);
    let used: GoogleDocSnapshot | undefined;
    let found = await this.#core.nativeRead(documentId, GOOGLE_DOC_MIME_TYPE)(
      async () => {
        // A snapshot inside its TTL, or the Doc fetched: never a revision probe, so the
        // lookup asks Google for one thing at most.
        used = await source.snapshot({ confirm: false });
        // Read in the stretch the snapshot arrived in; a snapshot just fetched is read in a
        // trial, which stores nothing of it. A failed search is answered, not thrown, so
        // that the read it made is authorized before the caller hears of it.
        return source.read(used, ({ copy }): { tabId: string } | { failure: unknown } => {
          try {
            let doc = savedDoc(copy);
            let tab = selectTab(doc, tabId);
            doc.locate(tab.tabId, quote, { wholeChips });
            return { tabId: tab.tabId };
          } catch (failure) {
            return { failure };
          }
        });
      },
      () => ({
        title: "Read Google Doc content",
        description: `Read the text of Google Doc ${documentId} to find the quoted text.`,
      }));
    // Authorized: a Doc just fetched is kept as the file's copy, whatever the search found.
    if (used) source.approved(used);
    if ("failure" in found) throw found.failure;
    return found.tabId;
  }

  async #liveComment(fileId: string, commentId: string) {
    let comment = await readLiveComment(this.#driveApi, fileId, commentId);
    if (!comment) throw new Error(COMMENT_NOT_FOUND);
    return comment;
  }

  #coreFor(queue: RpcStub<ApprovalQueue>): DriveCore {
    let common = {
      api: this.#driveApi,
      access: this.#writes.access,
      authorize: (description: ObservationDescription) => queue.authorizeObservation(description),
    };
    if (this.#scope.kind === "folder") {
      return new DriveFolderSessionCore({
        ...common, location: this.#location ?? {folderIds: [this.#scope.folderId]},
        refused: this.#docRefused,
      });
    }
    return new DriveSessionCore({...common, scope: this.#scope});
  }

  /**
   * Runs `use` against a capability-owned approval queue, disposing it if `use` throws.
   *
   * A capability handed to the caller outlives this session, so it pages through a queue of its
   * own; the queue is this session's to release until ownership transfers on success.
   */
  async #withQueue<T>(use: (queue: RpcStub<ApprovalQueue>, core: DriveCore) => Promise<T>) {
    let queue = this.#approvalQueue.dup();
    try {
      return await use(queue, this.#coreFor(queue));
    } catch (error) {
      queue[Symbol.dispose]();
      throw error;
    }
  }

  async #cursor(open: (core: DriveCore) => Promise<Pager<DriveEntry>>): Promise<Cursor<DriveEntry>> {
    return this.#withQueue(async (queue, core) => new RpcCursor(await open(core), queue));
  }

  /**
   * Opens a native file for `build`, handing it the file's ID, a queue of its own, the read every
   * fetch goes through, and the file as an edit names it.
   */
  async #openNative<T>(
    fileId: string,
    mimeType: string,
    description: string,
    build: (
      id: string, queue: RpcStub<ApprovalQueue>, read: NativeRead, target: DriveWriteTargetPayload,
    ) => T,
  ): Promise<T> {
    let id = await this.#fileId(fileId);
    return this.#withQueue(async (queue, core) => {
      let file = await core.openNative(id, mimeType, description);
      let target: DriveWriteTargetPayload = {
        fileId: file.id, fileName: shownFileName(file.name),
        ...(this.#location ? { folderIds: [...this.#location.folderIds] } : {}),
      };
      return build(file.id, queue, core.nativeRead(file.id, mimeType), target);
    });
  }
}

const UNCREATED_FOLDER =
  "This Google Drive folder is not created yet, so it holds nothing. Once its creation is " +
  "approved, open it from a new session.";

/**
 * A Drive folder GatekeeperVendor.createResource() was asked for, before its creation is approved:
 * empty, and named as it will be. Nothing it answers comes from Google, but its reads are audited
 * as every pending creation's are, with no subresources.
 */
@validateRpc()
class UncreatedDriveFolderSessionImpl extends RpcTarget
    implements GoogleDriveSession, GoogleDriveFolderSession {
  #title: string;
  #queue: RpcStub<ApprovalQueue>;

  constructor(title: string, queue: RpcStub<ApprovalQueue>) {
    super();
    this.#title = title;
    this.#queue = queue;
  }

  #audit(title: string, description: string): Promise<void> {
    return this.#queue.authorizeObservation({ title, description, subresources: [] });
  }

  async getScope(): Promise<DriveScope> {
    await this.#audit("Read Google Drive scope", `Read the name of Drive folder "${this.#title}", not created yet.`);
    return {
      kind: "folder", folderId: UNCREATED_FILE_ID, rootFolderId: UNCREATED_FILE_ID, name: this.#title,
      access: "read",
    };
  }

  async list(_options?: DriveListOptions): Promise<Cursor<DriveEntry>> {
    await this.#audit("Read Google Drive metadata", `Listed Drive folder "${this.#title}", not created yet: empty.`);
    return new RpcCursor<DriveEntry>({ next: async () => null });
  }

  async search(_query: DriveSessionSearchQuery): Promise<Cursor<DriveEntry>> {
    await this.#audit("Read Google Drive metadata", `Searched Drive folder "${this.#title}", not created yet: empty.`);
    return new RpcCursor<DriveEntry>({ next: async () => null });
  }

  async getEntry(_fileId: string): Promise<DriveEntry> {
    throw new Error(UNCREATED_FOLDER);
  }

  async openFolder(_folderId: string): Promise<GoogleDriveFolderSession> {
    throw new Error(UNCREATED_FOLDER);
  }

  async openGoogleDoc(_fileId: string): Promise<GoogleDocEditSession> {
    throw new Error(UNCREATED_FOLDER);
  }

  async openGoogleSheet(_fileId: string): Promise<GoogleSpreadsheetSession> {
    throw new Error(UNCREATED_FOLDER);
  }

  async openGoogleSlides(_fileId: string): Promise<GooglePresentationSession> {
    throw new Error(UNCREATED_FOLDER);
  }

  async readPdf(_fileId: string): Promise<DrivePdfText> {
    throw new Error(UNCREATED_FOLDER);
  }

  async readFile(_fileId: string, _options?: DriveFileReadOptions): Promise<DriveFileBytes> {
    throw new Error(UNCREATED_FOLDER);
  }

  async exportFile(_fileId: string, _format: DriveExportFormat): Promise<DriveExport> {
    throw new Error(UNCREATED_FOLDER);
  }

  // A folder not created yet holds no file to read or write comments on, share or move. Its agent
  // types are the read-only ones, so the writes are here only for the session's declared shape.
  async listComments(_fileId: string): Promise<Cursor<DriveComment>> {
    throw new Error(UNCREATED_FOLDER);
  }

  async comment(_fileId: string, _text: string, _options?: DriveCommentOptions): Promise<DriveComment> {
    throw new Error(UNCREATED_FOLDER);
  }

  async suggestEdit(
    _fileId: string, _oldText: string, _newText: string, _options?: DriveSuggestEditOptions,
  ): Promise<DocSuggestion> {
    throw new Error(UNCREATED_FOLDER);
  }

  async reply(_fileId: string, _commentId: string, _text: string): Promise<DriveCommentReply> {
    throw new Error(UNCREATED_FOLDER);
  }

  async resolve(_fileId: string, _commentId: string, _text?: string): Promise<DriveCommentReply> {
    throw new Error(UNCREATED_FOLDER);
  }

  async listAccess(_fileId: string): Promise<DriveAccess[]> {
    throw new Error(UNCREATED_FOLDER);
  }

  async share(
    _fileId: string, _grantee: DriveGrantee, _role: DriveShareRole, _options?: DriveShareOptions,
  ): Promise<DriveAccess> {
    throw new Error(UNCREATED_FOLDER);
  }

  async updateAccess(
    _fileId: string, _access: string | DriveGrantee, _role: DriveShareRole,
  ): Promise<DriveAccess> {
    throw new Error(UNCREATED_FOLDER);
  }

  async unshare(_fileId: string, _access: string | DriveGrantee): Promise<void> {
    throw new Error(UNCREATED_FOLDER);
  }

  async move(_fileId: string, _folderId: string): Promise<void> {
    throw new Error(UNCREATED_FOLDER);
  }

  async rename(_fileId: string, _name: string): Promise<void> {
    throw new Error(UNCREATED_FOLDER);
  }

  async copyFile(_fileId: string, _options?: DriveCopyOptions): Promise<DriveEntry> {
    throw new Error(UNCREATED_FOLDER);
  }

  async uploadFile(
    _name: string, content: string | Uint8Array | ReadableStream<Uint8Array>,
    _options?: DriveUploadOptions,
  ): Promise<DriveEntry> {
    if (content instanceof ReadableStream) void content.cancel().catch(() => {});
    throw new Error(UNCREATED_FOLDER);
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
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

export type BigQueryGatekeeperImplProps = {
  userObjectId: string;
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

@validateRpc()
export class BigQueryGatekeeperImpl
    extends DurableObject<Env, BigQueryGatekeeperImplProps>
    implements Gatekeeper<BigQuerySession> {
  #tokens = new AccessTokenCache(opts => {
      let stub: DurableObjectStub<UserAccount> = this.ctx.exports.UserAccount.get(
        this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
    return stub.getAccessToken(opts);
  });

  async #getAccessToken(opts?: AccessTokenRequest): Promise<string> {
    return this.#tokens.get(opts);
  }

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
    let api = new BigQueryApi(opts => this.#getAccessToken(opts));
    return new BigQuerySessionImpl(
      api,
      approvalQueue.dup(),
      this.ctx.props.scopedProjectId,
      this.ctx.props.scopedDatasetId,
      this.ctx.props.scopedTableId,
      this.ctx.props.queryProjectId,
    );
  }

  /** Read-only — no side-effecting actions. */
  async applyAction(_action: number): Promise<void> {}
  async rejectAction(_action: number): Promise<void> {}
  revertAction(_action: number): Promise<void> {
    throw new Error("BigQuery gatekeeper has no writable actions to revert");
  }

  // -------------------------------------------------------------------------
  // Observer tracking — strategy C, by dataset. Even a project- or table-scoped binding is checked
  // at dataset granularity: users may have IAM access to different datasets. Reads report each
  // dataset they reveal as a subresource, which the Workshop checks through verifyObserverAccess().
  //
  // This tracker now guards only legacy history: the datasets reads recorded before they reported
  // subresources, or that a read still running that code records. Reads no longer feed it, so
  // addObserver() verifies each observer against that history alone, through hasDatasetAccess,
  // which reuses no answers.

  get #observers(): ObserverTracker<BigQueryDatasetRef, Fetcher<GoogleVerifierApi>> {
    return new ObserverTracker(this.ctx.storage.kv, {
      setPrefix: "observedDataset:",
      // "/" cannot appear in either id, so it is an unambiguous separator.
      encode: ({ projectId, datasetId }) => `${projectId}/${datasetId}`,
      decode: encoded => {
        let slash = encoded.indexOf("/");
        return { projectId: encoded.slice(0, slash), datasetId: encoded.slice(slash + 1) };
      },
      hasAccess: (verifier, { projectId, datasetId }) =>
        verifier.hasDatasetAccess(projectId, datasetId),
      deniedMessage: ({ projectId, datasetId }) =>
        "This collaborator does not have access to the BigQuery dataset " +
        `\`${projectId}.${datasetId}\`, whose data this workspace has read, so they cannot be ` +
        "allowed to observe it.",
    });
  }

  async addObserver(id: string, user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    await this.#observers.addObserver(id, user as unknown as Fetcher<GoogleVerifierApi>);
  }

  async removeObserver(id: string): Promise<void> {
    this.#observers.removeObserver(id);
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

@validateRpc()
class BigQuerySessionImpl extends RpcTarget implements BigQuerySession {
  #api: BigQueryApi;
  #approvalQueue: RpcStub<ApprovalQueue>;
  #scopedProjectId?: string;
  #scopedDatasetId?: string;
  #scopedTableId?: string;
  #queryProjectId?: string;

  constructor(
    api: BigQueryApi,
    approvalQueue: RpcStub<ApprovalQueue>,
    scopedProjectId: string | undefined,
    scopedDatasetId: string | undefined,
    scopedTableId: string | undefined,
    queryProjectId?: string,
  ) {
    super();
    this.#api = api;
    this.#approvalQueue = approvalQueue;
    this.#scopedProjectId = scopedProjectId;
    this.#scopedDatasetId = scopedDatasetId;
    this.#scopedTableId = scopedTableId;
    this.#queryProjectId = queryProjectId;
  }

  // Authorize an observation, reporting as subresources the datasets whose data it reveals, which
  // the Workshop checks collaborators against. Use for every read; pass an empty `datasets` for
  // reads that reveal none (e.g. echoing the scoped project id).
  async #authorizeDatasets(
    datasets: { projectId: string; datasetId: string }[],
    description: ObservationDescription,
  ): Promise<void> {
    await this.#approvalQueue.authorizeObservation({
      ...description,
      subresources: [...new Set(datasets.map(bigQueryDatasetSubresource))],
    });
  }

  // The unique datasets referenced by a dry-run's `referencedTables` (format "project.dataset.table",
  // matching #checkScopedTables's parsing).
  static #datasetsFromReferencedTables(referenced: string[]): { projectId: string; datasetId: string }[] {
    let out: { projectId: string; datasetId: string }[] = [];
    for (let ref of referenced) {
      let parts = ref.split(".");
      if (parts.length === 3) out.push({ projectId: parts[0], datasetId: parts[1] });
    }
    return out;
  }

  // --- helpers -----------------------------------------------------------

  // The project every query job runs in and is billed to: the connection's query project when it
  // names one, else the scoped project. Fixed by the connection, never by the caller. BigQuery
  // requires `bigquery.jobs.create` here, which a dataset shared from another project does not
  // grant, so a connection to such a dataset names a project of the account's own.
  #billingProject(): string {
    if (this.#queryProjectId) return this.#queryProjectId;
    if (this.#scopedProjectId) return this.#scopedProjectId;
    throw new Error(
      "This session is not scoped to a project. Connect to a specific BigQuery project " +
      "(e.g. https://bigquery.googleapis.com/my-project) to run queries.");
  }

  // The default dataset lives in the data's project, whichever project the job runs in, so an
  // unqualified table name resolves where the connection points.
  #jobDefaultDataset(datasetId: string | undefined): { projectId: string; datasetId: string } | undefined {
    return datasetId ? { projectId: this.#scopedProjectId!, datasetId } : undefined;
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
    if (this.#scopedDatasetId) {
      if (opts?.defaultDataset && opts.defaultDataset !== this.#scopedDatasetId) {
        throw new Error(
          `Cannot override defaultDataset to "${opts.defaultDataset}" — this connection is ` +
          `scoped to "${this.#scopedDatasetId}".`);
      }
      return this.#scopedDatasetId;
    }
    return opts?.defaultDataset;
  }

  // Note: callers can still probe whether out-of-scope tables exist by attempting queries
  // and observing which error class fires (out-of-scope vs. not-found vs. DML-rejected).
  // The data is protected; the namespace is partly leaky.
  #checkScopedTables(referenced: string[]): void {
    if (!this.#scopedProjectId) throw new Error("BigQuery queries require a project-scoped binding.");
    // Empty referencedTables is fine for project-only scope (e.g. `SELECT 1`,
    // `SELECT CURRENT_TIMESTAMP()`) — there are no tables to scope-check. Only require
    // at least one referenced table when the binding narrows to a specific dataset or
    // table, since otherwise there's nothing to verify the scope against.
    if (referenced.length === 0) {
      if (this.#scopedDatasetId || this.#scopedTableId) {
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
      if (proj !== this.#scopedProjectId) {
        throw new Error(
          `Query references project "${proj}" but this connection is scoped to ` +
          `"${this.#scopedProjectId}".`);
      }
      if (this.#scopedDatasetId && ds !== this.#scopedDatasetId) {
        throw new Error(
          `Query references dataset "${proj}.${ds}" but this connection is scoped to ` +
          `"${this.#scopedProjectId}.${this.#scopedDatasetId}".`);
      }
      if (this.#scopedTableId && tbl !== this.#scopedTableId) {
        throw new Error(
          `Query references table "${ref}" but this connection is scoped to ` +
          `"${this.#scopedProjectId}.${this.#scopedDatasetId}.${this.#scopedTableId}".`);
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

  // --- API ---------------------------------------------------------------

  async query(sql: string, opts?: BigQueryQueryOptions): Promise<BigQueryQueryResult> {
    let billingProject = this.#billingProject();
    let defaultDataset = this.#effectiveDataset(opts);
    let maxBytes = opts?.maximumBytesBilled ?? DEFAULT_MAX_BYTES_BILLED;

    // Always dry-run first to enforce scope and get a cost estimate. Dry-runs are free
    // (BigQuery doesn't bill for them), and the response includes `referencedTables`
    // parsed by Google's own SQL engine — the only reliable way to check scope on
    // arbitrary SQL.
    let estimate = await this.#asJob(billingProject, () => this.#api.dryRun(billingProject, sql, {
      defaultDataset: this.#jobDefaultDataset(defaultDataset), params: opts?.params,
    }));
    this.#assertReadOnlyEstimate(estimate);
    this.#checkScopedTables(estimate.referencedTables);
    if (estimate.bytesProcessed > maxBytes) {
      throw new Error(
        `Query would process ${(estimate.bytesProcessed / 1e9).toFixed(2)} GB, exceeding the ` +
        `limit of ${(maxBytes / 1e9).toFixed(2)} GB. Pass a higher \`maximumBytesBilled\` to ` +
        `override.`);
    }

    let preview = sql.replace(/\s+/g, " ").trim().slice(0, 200);
    await this.#authorizeDatasets(
      BigQuerySessionImpl.#datasetsFromReferencedTables(estimate.referencedTables), {
      title: `BigQuery query: ${preview}`,
      description:
        `SQL preview: \`${preview}\`${sql.length > preview.length ? "..." : ""}\n` +
        (defaultDataset ? `Default dataset: \`${defaultDataset}\`\n` : "") +
        `Billing project: \`${billingProject}\`\n` +
        `Referenced tables: ${estimate.referencedTables.join(", ")}\n` +
        `Estimated bytes processed: ${estimate.bytesProcessed.toLocaleString()}\n` +
        `Maximum bytes billed: ${maxBytes.toLocaleString()}.`,
      containsRestrictedData: true,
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

    let estimate = await this.#asJob(billingProject, () => this.#api.dryRun(billingProject, sql, {
      defaultDataset: this.#jobDefaultDataset(defaultDataset), params: opts?.params,
    }));
    this.#assertReadOnlyEstimate(estimate);
    this.#checkScopedTables(estimate.referencedTables);

    let preview = sql.replace(/\s+/g, " ").trim().slice(0, 100);
    await this.#authorizeDatasets(
      BigQuerySessionImpl.#datasetsFromReferencedTables(estimate.referencedTables), {
      title: `BigQuery dry run: ${preview}`,
      description:
        `Estimated bytes processed: ${estimate.bytesProcessed.toLocaleString()}\n` +
        `Referenced tables: ${estimate.referencedTables.join(", ") || "(none)"}`,
      containsRestrictedData: true,
    });

    return estimate;
  }

  async getProject(): Promise<BigQueryProject> {
    let result: BigQueryProject = { projectId: this.#scopedProjectId! };
    // Echoes the project id the Gadget was bound to — reveals no dataset data, so no attribution.
    await this.#authorizeDatasets([], {
      title: "Get BigQuery project",
      description: `Returned the scoped project: \`${this.#scopedProjectId}\`.`,
      containsRestrictedData: true,
    });
    return result;
  }

  async listDatasets(projectId?: string): Promise<BigQueryDataset[]> {
    if (this.#scopedProjectId && projectId && projectId !== this.#scopedProjectId) {
      throw new Error(
        `Cannot list datasets in "${projectId}" — this connection is scoped to ` +
        `"${this.#scopedProjectId}".`);
    }
    let p = this.#scopedProjectId ?? projectId;
    if (!p) {
      throw new Error("listDatasets requires a projectId when the session is unscoped.");
    }

    if (this.#scopedDatasetId) {
      let dataset = await this.#api.getDataset(p, this.#scopedDatasetId);
      await this.#authorizeDatasets([{ projectId: p, datasetId: this.#scopedDatasetId }], {
        title: `List datasets in ${p}`,
        description: `Returned scoped dataset \`${p}.${this.#scopedDatasetId}\` (1 dataset).`,
        containsRestrictedData: true,
      });
      return [dataset];
    }

    let result = await this.#api.listDatasets(p);
    // Listing reveals each dataset's existence/name, so attribute to all of them.
    await this.#authorizeDatasets(result.map(ds => ({ projectId: p, datasetId: ds.datasetId })), {
      title: `List datasets in ${p}`,
      description: `Listed ${result.length} dataset(s) in \`${p}\`.`,
      containsRestrictedData: true,
    });
    return result;
  }

  async listTables(datasetId?: string, projectId?: string): Promise<BigQueryTable[]> {
    if (this.#scopedProjectId && projectId && projectId !== this.#scopedProjectId) {
      throw new Error(
        `Cannot list tables in project "${projectId}" — this connection is scoped to ` +
        `"${this.#scopedProjectId}".`);
    }
    if (this.#scopedDatasetId && datasetId && datasetId !== this.#scopedDatasetId) {
      throw new Error(
        `Cannot list tables in dataset "${datasetId}" — this connection is scoped to ` +
        `"${this.#scopedDatasetId}".`);
    }
    let p = this.#scopedProjectId ?? projectId;
    let d = this.#scopedDatasetId ?? datasetId;
    if (!p) throw new Error("listTables requires a projectId when the session is unscoped.");
    if (!d) throw new Error("listTables requires a datasetId when the session is unscoped.");

    if (this.#scopedTableId) {
      let { table } = await this.#api.getTable(p, d, this.#scopedTableId);
      await this.#authorizeDatasets([{ projectId: p, datasetId: d }], {
        title: `List tables in ${p}.${d}`,
        description: `Returned scoped table \`${p}.${d}.${this.#scopedTableId}\` (1 table).`,
        containsRestrictedData: true,
      });
      return [table];
    }

    let result = await this.#api.listTables(p, d);
    await this.#authorizeDatasets([{ projectId: p, datasetId: d }], {
      title: `List tables in ${p}.${d}`,
      description: `Listed ${result.length} table(s) in \`${p}.${d}\`.`,
      containsRestrictedData: true,
    });
    return result;
  }

  async describeTable(
    tableId?: string,
    datasetId?: string,
    projectId?: string,
  ): Promise<{ table: BigQueryTable; schema: BigQueryField[] }> {
    if (this.#scopedProjectId && projectId && projectId !== this.#scopedProjectId) {
      throw new Error(
        `Cannot describe table in project "${projectId}" — this connection is scoped to ` +
        `"${this.#scopedProjectId}".`);
    }
    if (this.#scopedDatasetId && datasetId && datasetId !== this.#scopedDatasetId) {
      throw new Error(
        `Cannot describe table in dataset "${datasetId}" — this connection is scoped to ` +
        `"${this.#scopedDatasetId}".`);
    }
    if (this.#scopedTableId && tableId && tableId !== this.#scopedTableId) {
      throw new Error(
        `Cannot describe table "${tableId}" — this connection is scoped to ` +
        `"${this.#scopedTableId}".`);
    }
    let p = this.#scopedProjectId ?? projectId;
    let d = this.#scopedDatasetId ?? datasetId;
    let t = this.#scopedTableId ?? tableId;
    if (!p) throw new Error("describeTable requires a projectId when the session is unscoped.");
    if (!d) throw new Error("describeTable requires a datasetId when the session is unscoped.");
    if (!t) throw new Error("describeTable requires a tableId when the session is unscoped.");

    let result = await this.#api.getTable(p, d, t);
    await this.#authorizeDatasets([{ projectId: p, datasetId: d }], {
      title: `Describe ${p}.${d}.${t}`,
      description:
        `Described table \`${p}.${d}.${t}\` (${result.schema.length} columns).`,
      containsRestrictedData: true,
    });
    return result;
  }
}
