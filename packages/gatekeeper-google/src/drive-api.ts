// Structured Google Drive API client shared by configurators, sessions, and observer verification.

import type { DriveUnit } from "./file-subresources";
import { AccessTokenProvider, fetchWithAuthRetry } from "./auth-retry";
import { obsContext } from "./observability";

const logger = obsContext.createLogger({ component: "gatekeeper.google.drive", vendorId: "google" });

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const DRIVE_BATCH_URL = "https://www.googleapis.com/batch/drive/v3";
/** The most files one Drive batch request asks about. */
export const MAX_BATCH_FILES = 100;
const MAX_BATCH_RESPONSE_BYTES = 1_000_000;
const MAX_JSON_RESPONSE_BYTES = 5_000_000;
/** Per-attempt budget for a file download, which carries far more than a metadata read. */
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** Covers the conversion too, which Drive finishes before it answers an upload's last chunk. */
const UPLOAD_TIMEOUT_MS = 120_000;
/** For opening an upload session and for each chunk but the last, which Drive only stores. */
const UPLOAD_CHUNK_TIMEOUT_MS = 30_000;
/** What an upload session is sent at a time: a multiple of the 256 KiB Drive asks of all but the last chunk. */
const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
/** Requests to an upload session that may fail, or leave it holding no more, before a chunk is given up. */
const UPLOAD_ATTEMPTS = 3;
const UPLOAD_RETRY_DELAY_MS = 500;
/**
 * Parents one `q` may name. Drive documents no query-length limit, so this is ours: the batched
 * parent proof chunks at 100, and without a cap here a longer set would pass that and then fail
 * the search with an opaque provider 400.
 */
export const MAX_QUERY_PARENTS = 50;

const DRIVE_FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

/** Whether `id` has the shape of a Drive file ID, checked before it reaches a Drive request path. */
export function isDriveFileId(id: string): boolean {
  return DRIVE_FILE_ID_PATTERN.test(id);
}

function requireDriveFileId(id: string): void {
  if (!isDriveFileId(id)) throw new Error("Not a Google Drive file ID.");
}

/**
 * Loose on purpose: Docs and Sheets name comments `doco.…` and Slides an 11-character token. At
 * least one letter or digit, so a `.` or `..` segment cannot climb the request path.
 */
const DRIVE_COMMENT_ID_PATTERN = /^(?=.*[A-Za-z0-9])[A-Za-z0-9._-]{1,256}$/;

/**
 * Whether `id` has the shape of a Drive comment ID, checked before it reaches a Drive request path.
 * Reply IDs share the shape.
 */
export function isDriveCommentId(id: string): boolean {
  return DRIVE_COMMENT_ID_PATTERN.test(id);
}

function requireDriveCommentId(id: string): void {
  if (!isDriveCommentId(id)) throw new Error("Not a Google Drive comment ID.");
}

const DRIVE_PERMISSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * A Drive permission ID: a long number for a person, group or domain, or `anyoneWithLink` /
 * `anyone`.
 */
export function isDrivePermissionId(id: string): boolean {
  return DRIVE_PERMISSION_ID_PATTERN.test(id);
}

function requireDrivePermissionId(id: string): void {
  if (!isDrivePermissionId(id)) throw new Error("Not a Google Drive access ID.");
}

/** Exact MIME type Drive gives a native folder. A shortcut to one has its own type, not this. */
export const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";

/** MIME type of a shortcut, which stands for the file or folder in its `shortcutDetails`. */
export const SHORTCUT_MIME_TYPE = "application/vnd.google-apps.shortcut";

/** The subset of Drive's file resource this gatekeeper asks for. */
export type DriveFile = {
  id: string;
  name: string;
  mimeType?: string;
  modifiedTime?: string;
  size?: string;
  parents?: string[];
  driveId?: string;
  owners?: { displayName?: string; emailAddress?: string }[];
  webViewLink?: string;
  trashed?: boolean;
  /** `canAddChildren`: whether the account can put files in this folder. */
  capabilities?: { canListChildren?: boolean; canDownload?: boolean; canAddChildren?: boolean };
  shortcutDetails?: { targetId?: string; targetMimeType?: string };
};

/**
 * The minimal per-file facts a folder-scope descendant proof rests on.
 *
 * Deliberately narrower than {@link DriveFile}: an ancestry walk touches folders the caller never
 * asked about and must never see, so it fetches only what membership is decided from, plus what
 * this account may do, which a write is checked against in the same read. Each capability is what
 * one thing is decided from: `canComment` a comment, `canShare` a sharing change,
 * `canAddChildren` the destination of a move, a copy or an upload, `canMoveItemWithinDrive` a
 * move's file, `canRename` a rename's file, `canCopy` a copy's file, `canDownload` an exported
 * copy's file, `canEdit` an edit of a Doc, Sheet or Slides file, `canModifyContent` a replacement
 * of a file's content: an editor of a file whose content is locked may change all of it but its
 * content (https://developers.google.com/workspace/drive/api/guides/content-restrictions). One a
 * part does not carry is absent here, which reads as "cannot".
 */
export type DriveScopeNode = {
  id: string;
  /**
   * The file's name: present only for the one file a read names in `nameOf`, a rename's target or
   * the file an upload replaces, so that no folder on a path proved along it is read for its name.
   */
  name?: string;
  mimeType?: string;
  parents?: string[];
  driveId?: string;
  trashed?: boolean;
  canListChildren?: boolean;
  canDownload?: boolean;
  canComment?: boolean;
  canShare?: boolean;
  canAddChildren?: boolean;
  canMoveItemWithinDrive?: boolean;
  canRename?: boolean;
  canCopy?: boolean;
  canEdit?: boolean;
  canModifyContent?: boolean;
  /** A shortcut's target, which a folder binding's reads follow from the folder it sits in. */
  shortcutTargetId?: string;
};

/** Field mask for the facts {@link DriveApi.getScopeNodes} uses to prove scope. */
const DRIVE_SCOPE_NODE_FIELDS = "id,mimeType,parents,driveId,trashed,shortcutDetails(targetId)," +
  "capabilities(canListChildren,canDownload,canComment,canShare,canAddChildren," +
  "canMoveItemWithinDrive,canRename,canCopy,canEdit,canModifyContent)";

/** Field mask for {@link DriveApi.findShortcut}: what proves a shortcut a folder's child. */
const SHORTCUT_NODE_FIELDS = "id,mimeType,parents,driveId,trashed,shortcutDetails(targetId)";

/** Field mask for {@link DriveApi.checkObservations}: a scope node, and whether it may be downloaded. */
const DRIVE_OBSERVATION_FIELDS =
  "id,mimeType,parents,driveId,trashed,capabilities(canListChildren,canDownload)";

/**
 * Whether these facts describe a live native folder holding `capability`: one whose children this
 * account can list is one a binding may stand on, and one it can add children to takes a creation.
 *
 * The one definition of that triple. Every record shape reaches it through the adapters below, so a
 * check can never accidentally assert two of the three.
 */
function liveFolderWith(
  mimeType: string | undefined, trashed: boolean | undefined,
  capability: boolean | undefined,
): boolean {
  return mimeType === FOLDER_MIME_TYPE && trashed === false && capability === true;
}

/** {@link liveFolderWith} listing, for the narrow ancestry-proof shape. */
export function isListableFolderNode(node: DriveScopeNode): boolean {
  return liveFolderWith(node.mimeType, node.trashed, node.canListChildren);
}

/** {@link liveFolderWith} listing, for a full file resource. */
export function isListableFolderFile(file: DriveFile): boolean {
  return liveFolderWith(file.mimeType, file.trashed, file.capabilities?.canListChildren);
}

/** {@link liveFolderWith} adding children, for a full file resource. */
export function isAddableFolderFile(file: DriveFile): boolean {
  return liveFolderWith(file.mimeType, file.trashed, file.capabilities?.canAddChildren);
}

/** The per-file field mask. `getFile` sends this; {@link DRIVE_FILE_FIELDS} wraps it for lists. */
export const DRIVE_FILE_ITEM_FIELDS = [
  "id", "name", "mimeType", "modifiedTime", "size", "parents", "driveId", "trashed",
  "owners(displayName,emailAddress)", "webViewLink",
  "capabilities(canListChildren,canDownload,canAddChildren)", "shortcutDetails(targetId,targetMimeType)",
].join(",");

/** Drive returns only requested fields, so this mask and {@link DriveFile} travel together. */
const DRIVE_FILE_FIELDS = `incompleteSearch,nextPageToken,files(${DRIVE_FILE_ITEM_FIELDS})`;

/** What converting a file reads of its source. */
export type DriveConversionSource = {
  id: string;
  name: string;
  mimeType?: string;
  modifiedTime?: string;
  /** Bytes, as a decimal string. */
  size?: string;
  parents?: string[];
  driveId?: string;
  trashed?: boolean;
  canCopy?: boolean;
};

/** Field mask for {@link DriveConversionSource}; its own, so agent listings never widen. */
const CONVERSION_SOURCE_FIELDS =
  "id,name,mimeType,modifiedTime,size,parents,driveId,trashed,capabilities(canCopy)";

/** A native copy made from an Office file, as Drive describes it. */
export type DriveConvertedCopy = {
  id: string;
  name: string;
  mimeType?: string;
  parents?: string[];
  createdTime?: string;
  trashed?: boolean;
  /** Whether the connected account may edit it; a copy another user made may be visible too. */
  canEdit?: boolean;
  appProperties?: Record<string, string>;
};

/** Field mask for {@link DriveConvertedCopy}. */
const CONVERTED_COPY_FIELDS =
  "id,name,mimeType,parents,createdTime,trashed,capabilities(canEdit),appProperties";

/** The app property naming the file a copy was converted from. */
export const CONVERTED_FROM_PROPERTY = "gadgetsConvertedFrom";
/** The app property recording the source's `modifiedTime` when it was copied. */
export const SOURCE_MODIFIED_PROPERTY = "gadgetsSourceModified";
/**
 * The app property a copy queued for approval is made with, holding a random token of its own, so
 * that a send whose answer was lost can find what it made.
 */
export const COPY_TOKEN_PROPERTY = "gadgetsCopyToken";
/** The app property a queued upload Drive gives an ID of its own carries, as a copy carries {@link COPY_TOKEN_PROPERTY}. */
export const UPLOAD_TOKEN_PROPERTY = "gadgetsUploadToken";
/** An app property a queued write's file is found by, holding that write's random token. */
export type TokenProperty = typeof COPY_TOKEN_PROPERTY | typeof UPLOAD_TOKEN_PROPERTY;
/**
 * The app property marking a file a save made: only such a file is saved over, whatever else the
 * account may edit.
 */
export const SAVED_PROPERTY = "gadgetsSaved";

/** What Drive made of a copy or an upload: its ID and type. */
export type DriveMadeFile = { id: string; mimeType?: string };

/** Field mask for {@link DriveMadeFile}. */
const MADE_FILE_FIELDS = "id,mimeType";

/** A {@link DriveMadeFile} from Drive's answer, whose `id` the caller has checked. */
function madeFile(id: string, mimeType: unknown): DriveMadeFile {
  let type = optionalString(mimeType, "file mimeType");
  return { id, ...(type === undefined ? {} : { mimeType: type }) };
}

/** What {@link DriveApi.upload} makes: a new file with this metadata, or new content for a file. */
export type DriveUploadTarget =
  | {
    create: {
      /** An ID from generateFileId(), which makes the upload safe to send again. */
      id?: string;
      name: string;
      parents: string[];
      /** The file's type; a Google-native one has Drive convert the upload into it. */
      mimeType?: string;
      appProperties?: Record<string, string>;
    };
    /**
     * Lets the domain's default visibility for new files apply, as it does to a file the user
     * makes in Drive: a save is the user's. Left out, the file takes only its folder's sharing.
     */
    domainDefaultVisibility?: true;
  }
  | { replace: string };

/** Which version of its content a file holds: what a replacement records when queued and checks when approved. */
export type DriveContentVersion = {
  id: string;
  headRevisionId?: string;
  /** Hex SHA-256 of the content; Drive gives none for a Google-native file. */
  sha256Checksum?: string;
  /** Bytes, as a decimal string. */
  size?: string;
  modifiedTime?: string;
  /** Whether the connected account may change the content, which a lock on it refuses an editor. */
  canModifyContent?: boolean;
};

/** Field mask for {@link DriveContentVersion}. */
const CONTENT_VERSION_FIELDS =
  "id,headRevisionId,sha256Checksum,size,modifiedTime,capabilities(canModifyContent)";

/** Where a native copy landed: in the source's folder, or in My Drive when that could not take it. */
export type DriveCopyLocation = "besideOriginal" | "myDrive";

/** Drive's alias for the connected account's My Drive root folder. */
export const MY_DRIVE_ROOT = "root";

/** Clauses only the gatekeeper's own lookups add, never built from agent or iframe input. */
type InternalDriveQuery = {
  /** Files whose {@link CONVERTED_FROM_PROPERTY} names this source. */
  convertedFrom?: string;
  /**
   * Files shared with the group or person at `address`: ones it can read or edit, or with
   * `writers`, edit. The address is the gatekeeper's, from a connection's resolved group.
   */
  sharedWith?: { address: string; writers?: true };
};

/** Structured Drive search clauses. Every populated field is AND-ed. */
export type DriveFileQuery = {
  /** Single-type shorthand. */
  mimeType?: string;
  mimeTypes?: string[];
  /** Name prefix; Drive spells its prefix-only operator `contains`. */
  namePrefix?: string;
  /** This name exactly. */
  name?: string;
  fullTextContains?: string;
  modifiedAfter?: string;
  modifiedBefore?: string;
  /** Proven parent folders; a file matches when any one of them is its direct parent. */
  directParentIds?: readonly string[];
  /** Only files shared with this account by others, as Drive's "Shared with me" lists them. */
  sharedWithMe?: boolean;
  /** Leaves out folders, though not shortcuts to them, whose target the query cannot see. */
  excludeFolders?: boolean;
};

/**
 * Which corpus `listFiles` searches.
 *
 * One value rather than the provider's independent `corpora`/`driveId` pair: a shared-drive
 * binding's whole boundary is those two travelling together, and `driveId` without
 * `corpora: "drive"` silently falls back to the user corpus. `allDrives` spans My Drive, "Shared
 * with me", and every shared drive this account is a member of.
 */
export type DriveCorpus =
  | { kind: "user" }
  | { kind: "allDrives" }
  | { kind: "drive"; driveId: string };

export type DriveListFilesOptions = DriveFileQuery & {
  pageSize?: number;
  pageToken?: string;
  /** `null` preserves Drive's relevance ordering for full-text search. */
  orderBy?: string | null;
  /** Defaults to the connected account's user corpus. */
  corpus?: DriveCorpus;
};

export type DriveFileList = { files: DriveFile[]; nextPageToken?: string };

/** A shared drive this account is a member of. Its id is also its root folder's. */
export type DriveSharedDrive = { id: string; name: string; canAddChildren?: boolean };

export type DriveSharedDriveList = { drives: DriveSharedDrive[]; nextPageToken?: string };

/** Drive refused because the API is not enabled on this OAuth project. */
export class DriveApiDisabledError extends Error {}

/** Sanitized HTTP failure from the Google Drive API. */
export class DriveApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly reason?: string,
  ) {
    super(`Google Drive API request failed: ${status}${
      reason ? ` (${REASON_EXPLANATIONS[reason] ?? reason})` : ""}`);
  }

  /**
   * Whether this failure describes the account or the app rather than one file.
   *
   * A file-specific denial is a scope fact a caller may record; these are not, so recording one
   * would narrow a listing or deny a binding on an outage.
   */
  get isAccountWide(): boolean {
    return this.status === 403 && this.reason !== undefined &&
      ACCOUNT_WIDE_403_REASONS.has(this.reason);
  }
}

const MAX_ERROR_BODY_BYTES = 4096;
const API_DISABLED_REASON = "accessNotConfigured";
const ACCOUNT_WIDE_403_REASONS = new Set([
  "dailyLimitExceeded",
  "rateLimitExceeded",
  "userRateLimitExceeded",
  // The domain administrator has disabled Drive for this app, for every file it might ask about.
  "domainPolicy",
]);

/** Reasons whose bare code leaves a caller nothing to act on. */
const REASON_EXPLANATIONS: Record<string, string> = {
  teamDriveMembershipRequired:
    "the connected account is not a member of the shared drive this item belongs to",
  cannotDownloadFile:
    "the connected account is not allowed to download this file; its owner or administrator " +
    "has restricted downloading it",
  cannotDownloadAbusiveFile:
    "Google identified this file as malware or spam, so only its owner can download it",
};

/** Whether Drive refused a shared drive's corpus because the account is not the drive's member. */
function membershipRequired(error: unknown): boolean {
  return error instanceof DriveApiRequestError && error.status === 403 &&
    error.reason === "teamDriveMembershipRequired";
}

function googleErrorReason(value: unknown): string | undefined {
  if (!isRecord(value) || !isRecord(value.error) || !Array.isArray(value.error.errors)) {
    return undefined;
  }
  let first = value.error.errors[0];
  if (!isRecord(first)) return undefined;
  let reason = first.reason;
  return typeof reason === "string" && /^\w{1,64}$/.test(reason) ? reason : undefined;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  tooLargeMessage: string,
): Promise<string> {
  if (!response.body) return "";
  let reader = response.body.getReader();
  let decoder = new TextDecoder();
  let chunks: string[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      let { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error(tooLargeMessage);
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
  chunks.push(decoder.decode());
  return chunks.join("");
}

/**
 * `fetch`'s answer, which must begin within {@link DOWNLOAD_TIMEOUT_MS}. Its body is not timed: it
 * is read at the caller's pace, for as long as a file of any size takes.
 */
async function beginTimed(fetch: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
  let begin = new AbortController();
  let timer = setTimeout(
    () => begin.abort(new DOMException("Google Drive did not answer in time.", "TimeoutError")),
    DOWNLOAD_TIMEOUT_MS);
  try {
    return await fetch(begin.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** A 206's `Content-Range`: where its bytes start and end, and the whole file's size unless `*`. */
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/;

function googleErrorReasonFromText(text: string): string | undefined {
  try {
    return googleErrorReason(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** Parses a Drive JSON body without exposing its metadata in failures. */
function parseDriveJson(text: string, context: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Google Drive ${context} was not valid JSON (${text.length} UTF-16 code units)`);
  }
}

/** The reason Drive gives for the failure `response` is, reading its body. */
export async function driveErrorReason(response: Response): Promise<string | undefined> {
  let text = await readBoundedText(
    response, MAX_ERROR_BODY_BYTES, "Google Drive error response was too large").catch(() => "");
  return googleErrorReasonFromText(text);
}

async function driveError(response: Response): Promise<Error> {
  let reason = await driveErrorReason(response);
  if (response.status === 403 && reason === API_DISABLED_REASON) {
    return new DriveApiDisabledError(
      "the Google Drive API is not enabled for this OAuth project");
  }
  return new DriveApiRequestError(response.status, reason);
}

/** Whether Drive refused for now, with the 403 it throttles with: like a 429, worth waiting out. */
const isThrottle = (error: Error) => error instanceof DriveApiRequestError && error.status === 403 &&
  (error.reason === "rateLimitExceeded" || error.reason === "userRateLimitExceeded");

/**
 * Sends `bytes`, which start at `start` of the file, to the upload session at `session`, whose URL
 * is its own credential; `total` is the file's size, given with its last chunk. Returns the body
 * of Drive's answer to the last chunk, or nothing once it holds every byte of an earlier one, and
 * throws its refusal. After a reply that is lost, failed or cut short it waits, asks what the
 * session holds, and sends only the rest, so nothing Drive finished is sent again.
 * `beforeCommit` is awaited before each request that sends the last chunk, the only requests
 * that can complete the file, and throws to send none: not before a question of what the session
 * holds, nor before one sent once Drive said it holds every byte, which a proof that fails can
 * no longer undo. `uncommit` is called whenever Drive answers the last chunk, or a question of
 * what the session holds after it, with a 308 that leaves bytes of it out: a 308 means the upload
 * must continue, and one whose `Range` leaves bytes out says they never arrived. Drive makes the
 * file only once it has them all, so no request sent so far made it. It is called too when Drive
 * refuses a request that sends the last chunk as too many, or answers one with a 404 or 410: the
 * session expired, and the upload must start again from the beginning
 * (https://developers.google.com/workspace/drive/api/guides/manage-uploads#resume-upload), so
 * that request was taken by nothing, and one is sent only once every earlier one was shown by a
 * 308 to have made nothing. A 404 or 410, or a refusal, to a question of what the session holds
 * leaves open whether the request whose answer was lost made the file before the session went.
 */
async function putUploadChunk(
  session: string, bytes: Uint8Array, start: number, total?: number,
  beforeCommit?: () => Promise<unknown>, uncommit?: () => void,
): Promise<string | undefined> {
  let ask = false;
  /** Whether Drive said the session holds every byte of the file, which leaves open whether it made it. */
  let heldAll = false;
  for (let failures = 0; failures < UPLOAD_ATTEMPTS;) {
    let commits = total !== undefined && !ask && !heldAll;
    let range = ask || !bytes.length ? "*" : `${start}-${start + bytes.length - 1}`;
    if (commits) await beforeCommit?.();
    // An empty file's content goes with no range, as Google's Python client sends it
    // (googleapiclient/http.py, `next_chunk`): `bytes */0` asks what the session holds
    // (https://developers.google.com/workspace/drive/api/guides/manage-uploads#resume-upload).
    let headers = total === 0 && commits ? undefined : { "Content-Range": `bytes ${range}/${total ?? "*"}` };
    let response = await fetch(session, {
      // Drive asks for more with a 308, which is not a redirect to follow.
      method: "PUT", headers, redirect: "manual",
      body: ask ? undefined : bytes,
      signal: AbortSignal.timeout(total === undefined ? UPLOAD_CHUNK_TIMEOUT_MS : UPLOAD_TIMEOUT_MS),
    }).catch(() => undefined);
    if (response?.ok) {
      // The file is made by now, so a body that fails to arrive is asked for again, not given up.
      let made = await readBoundedText(response, MAX_JSON_RESPONSE_BYTES, "Google Drive response was too large")
        .catch(() => undefined);
      if (made !== undefined) return made;
      response = undefined;
    }
    if (response?.status === 308) {
      void response.body?.cancel();
      // What the session holds: `Range: bytes=0-N`, or no header when it holds nothing.
      let held = Number(/-(\d+)$/.exec(response.headers.get("Range") ?? "")?.[1] ?? -1) + 1;
      if (held < start || held > start + bytes.length) break;
      if (total !== undefined) {
        if (held < start + bytes.length) uncommit?.();
        else heldAll = true;
      }
      if (held === start && !ask) failures++;
      bytes = bytes.subarray(held - start);
      start = held;
      ask = false;
      if (!bytes.length && total === undefined) return undefined;
    } else {
      let throttled = response?.status === 429;
      if (response && response.status < 500 && !throttled) {
        // The session is gone, which says nothing of the folder or file it was opened for.
        if (response.status === 404 || response.status === 410) {
          if (commits) uncommit?.();
          throw new Error("Google Drive ended the upload before the file was sent. Save it again.");
        }
        let refusal = await driveError(response);
        // A refusal to say what the session holds once a request of the last chunk went
        // unanswered leaves open whether that request made the file: only a 200 or 201 or a 308
        // tells (https://developers.google.com/workspace/drive/api/guides/manage-uploads#resume-upload).
        if (!isThrottle(refusal)) {
          throw total !== undefined && !commits
            ? new Error("Google Drive did not say whether the upload was made", { cause: refusal })
            : refusal;
        }
        throttled = true;
      } else {
        void response?.body?.cancel();
      }
      if (throttled && commits) uncommit?.();
      await new Promise(resolve => setTimeout(resolve, UPLOAD_RETRY_DELAY_MS * 2 ** failures++));
      ask = true;
    }
  }
  throw new Error("Google Drive did not take the upload");
}

/** `bytes` in whole megabytes, rounded up, for a size limit's message. */
export function megabytes(bytes: number): string {
  return String(Math.ceil(bytes / (1024 * 1024)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`Invalid Google Drive ${field}`);
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`Invalid Google Drive ${field}`);
  return value;
}

function optionalFields(value: Record<string, unknown>, fields: readonly string[]): Record<string, string> {
  let result: Record<string, string> = {};
  for (let field of fields) {
    let parsed = optionalString(value[field], `file ${field}`);
    if (parsed !== undefined) result[field] = parsed;
  }
  return result;
}

function optionalParents(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(parent => typeof parent !== "string")) {
    throw new Error("Invalid Google Drive file parents");
  }
  return value as string[];
}

function optionalCapabilities(value: unknown): DriveFile["capabilities"] {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error("Invalid Google Drive file capabilities");
  let canListChildren = optionalBoolean(value.canListChildren, "file capabilities.canListChildren");
  let canDownload = optionalBoolean(value.canDownload, "file capabilities.canDownload");
  let canAddChildren = optionalBoolean(value.canAddChildren, "file capabilities.canAddChildren");
  return {
    ...(canListChildren === undefined ? {} : { canListChildren }),
    ...(canDownload === undefined ? {} : { canDownload }),
    ...(canAddChildren === undefined ? {} : { canAddChildren }),
  };
}

function optionalCapability(value: unknown, capability: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error("Invalid Google Drive file capabilities");
  return optionalBoolean(value[capability], `file capabilities.${capability}`);
}

function parseDriveFile(value: unknown): DriveFile {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string") {
    throw new Error("Invalid Google Drive file response");
  }
  let owners: DriveFile["owners"];
  if (value.owners !== undefined) {
    if (!Array.isArray(value.owners)) throw new Error("Invalid Google Drive file owners");
    owners = value.owners.map(owner => {
      if (!isRecord(owner)) throw new Error("Invalid Google Drive file owner");
      return optionalFields(owner, ["displayName", "emailAddress"]);
    });
  }
  let shortcutDetails: DriveFile["shortcutDetails"];
  if (value.shortcutDetails !== undefined) {
    if (!isRecord(value.shortcutDetails)) throw new Error("Invalid Google Drive shortcut details");
    shortcutDetails = optionalFields(value.shortcutDetails, ["targetId", "targetMimeType"]);
  }
  let capabilities = optionalCapabilities(value.capabilities);
  let parents = optionalParents(value.parents);
  let trashed = optionalBoolean(value.trashed, "file trashed");
  return {
    id: value.id,
    name: value.name,
    ...optionalFields(value, [
      "mimeType", "modifiedTime", "size", "driveId", "webViewLink",
    ]),
    ...(parents ? { parents } : {}),
    ...(owners ? { owners } : {}),
    ...(trashed === undefined ? {} : { trashed }),
    ...(capabilities ? { capabilities } : {}),
    ...(shortcutDetails ? { shortcutDetails } : {}),
  };
}

function optionalAppProperties(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.values(value).some(entry => typeof entry !== "string")) {
    throw new Error("Invalid Google Drive file appProperties");
  }
  return value as Record<string, string>;
}

function requireIdAndName(value: unknown): Record<string, unknown> & { id: string; name: string } {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string") {
    throw new Error("Invalid Google Drive file response");
  }
  return value as Record<string, unknown> & { id: string; name: string };
}

function parseConversionSource(value: unknown): DriveConversionSource {
  let file = requireIdAndName(value);
  let canCopy: boolean | undefined;
  if (file.capabilities !== undefined) {
    if (!isRecord(file.capabilities)) throw new Error("Invalid Google Drive file capabilities");
    canCopy = optionalBoolean(file.capabilities.canCopy, "file capabilities.canCopy");
  }
  let parents = optionalParents(file.parents);
  let trashed = optionalBoolean(file.trashed, "file trashed");
  return {
    id: file.id,
    name: file.name,
    ...optionalFields(file, ["mimeType", "modifiedTime", "size", "driveId"]),
    ...(parents ? { parents } : {}),
    ...(trashed === undefined ? {} : { trashed }),
    ...(canCopy === undefined ? {} : { canCopy }),
  };
}

function parseConvertedCopy(value: unknown): DriveConvertedCopy {
  let file = requireIdAndName(value);
  let canEdit: boolean | undefined;
  if (file.capabilities !== undefined) {
    if (!isRecord(file.capabilities)) throw new Error("Invalid Google Drive file capabilities");
    canEdit = optionalBoolean(file.capabilities.canEdit, "file capabilities.canEdit");
  }
  let parents = optionalParents(file.parents);
  let trashed = optionalBoolean(file.trashed, "file trashed");
  let appProperties = optionalAppProperties(file.appProperties);
  return {
    id: file.id,
    name: file.name,
    ...optionalFields(file, ["mimeType", "createdTime"]),
    ...(parents ? { parents } : {}),
    ...(trashed === undefined ? {} : { trashed }),
    ...(canEdit === undefined ? {} : { canEdit }),
    ...(appProperties ? { appProperties } : {}),
  };
}

/** Whether Drive refused because the token lacks a scope the request needs. */
export function isInsufficientScope(error: unknown): boolean {
  return error instanceof DriveApiRequestError && error.status === 403 &&
    error.reason === "insufficientPermissions";
}

/**
 * Drive's indistinguishable "absent or not permitted" answer about one file.
 *
 * One definition, because the session cores, the batch path and the configurator must agree on it:
 * a reason Google documents as account-wide is an outage, not a scope fact, and recording it would
 * narrow a listing or deny a binding for everyone.
 */
export function isFileInvisible(error: unknown): boolean {
  return error instanceof DriveApiRequestError && !error.isAccountWide &&
    (error.status === 403 || error.status === 404);
}

/**
 * Whether Drive refused to send a file's content because the token cannot read content at all.
 * A token holding only `drive.metadata.readonly` is refused a download with
 * `appNotAuthorizedToFile`, which {@link isInsufficientScope} does not match.
 */
export function lacksFileContentAccess(error: unknown): boolean {
  return isInsufficientScope(error) || (error instanceof DriveApiRequestError &&
    error.status === 403 && error.reason === "appNotAuthorizedToFile");
}

const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded"]);

/**
 * A failed conversion request in our own words, from the status and reason alone; anything that
 * is not a Drive HTTP failure is returned as it is.
 */
export function conversionError(error: unknown): unknown {
  if (!(error instanceof DriveApiRequestError)) return error;
  let { status, reason } = error;
  if (status === 404) {
    return new Error(
      "Google Drive could not find this file, or the connected account cannot open it.");
  }
  if (status === 429 || (status === 403 && reason !== undefined && RATE_LIMIT_REASONS.has(reason))) {
    return new Error("Google Drive is limiting requests from this account. Try again in a minute.");
  }
  if (status === 403 && reason === "cannotCopyFile") {
    return new Error("The owner of this file has turned off copying, so Google Drive cannot copy it.");
  }
  if (status === 403 && reason === "storageQuotaExceeded") {
    return new Error("The connected Google account has no Drive storage left for the copy.");
  }
  if (isInsufficientScope(error)) {
    return new Error("The connected Google account has not granted access to copy Drive files.");
  }
  return new Error(`Google Drive could not make the copy [http=${status}].`);
}

/**
 * Parses one batch part's body as the scope node for `fileId`.
 *
 * The echo check is load-bearing, not defensive noise: these nodes decide whether a file is inside
 * the bound folder, and a body answering for some other file would decide it from the wrong facts.
 */
function parseDriveScopeNode(body: string, fileId: string): DriveScopeNode {
  let value = parseDriveJson(body, "batch response part");
  if (!isRecord(value) || value.id !== fileId) {
    throw new Error("Google Drive batch response did not echo the requested file ID");
  }
  return scopeNodeFrom(value, fileId);
}

function scopeNodeFrom(value: Record<string, unknown>, fileId: string): DriveScopeNode {
  let parents = optionalParents(value.parents);
  let trashed = optionalBoolean(value.trashed, "file trashed");
  let capabilities = optionalCapabilities(value.capabilities);
  let canListChildren = capabilities?.canListChildren;
  let canDownload = capabilities?.canDownload;
  let canComment = optionalCapability(value.capabilities, "canComment");
  let canShare = optionalCapability(value.capabilities, "canShare");
  let canAddChildren = optionalCapability(value.capabilities, "canAddChildren");
  let canMoveItemWithinDrive = optionalCapability(value.capabilities, "canMoveItemWithinDrive");
  let canRename = optionalCapability(value.capabilities, "canRename");
  let canCopy = optionalCapability(value.capabilities, "canCopy");
  let canEdit = optionalCapability(value.capabilities, "canEdit");
  let canModifyContent = optionalCapability(value.capabilities, "canModifyContent");
  let shortcutTargetId: string | undefined;
  if (value.shortcutDetails !== undefined) {
    if (!isRecord(value.shortcutDetails)) throw new Error("Invalid Google Drive shortcut details");
    shortcutTargetId = optionalString(value.shortcutDetails.targetId, "shortcut targetId");
  }
  return {
    id: fileId,
    ...optionalFields(value, ["name", "mimeType", "driveId"]),
    ...(parents ? { parents } : {}),
    ...(trashed === undefined ? {} : { trashed }),
    ...(canListChildren === undefined ? {} : { canListChildren }),
    ...(canDownload === undefined ? {} : { canDownload }),
    ...(canComment === undefined ? {} : { canComment }),
    ...(canShare === undefined ? {} : { canShare }),
    ...(canAddChildren === undefined ? {} : { canAddChildren }),
    ...(canMoveItemWithinDrive === undefined ? {} : { canMoveItemWithinDrive }),
    ...(canRename === undefined ? {} : { canRename }),
    ...(canCopy === undefined ? {} : { canCopy }),
    ...(canEdit === undefined ? {} : { canEdit }),
    ...(canModifyContent === undefined ? {} : { canModifyContent }),
    ...(shortcutTargetId === undefined ? {} : { shortcutTargetId }),
  };
}

/** Escapes a value for interpolation into a Drive `q` string literal. */
export function escapeDriveQueryLiteral(value: string): string {
  let backslash = "\\";
  return value.replaceAll(backslash, backslash + backslash).replaceAll("'", backslash + "'");
}

function literalClause(field: string, operator: string, value: string): string {
  return `${field} ${operator} '${escapeDriveQueryLiteral(value)}'`;
}

/**
 * Assembles a Drive `q` from structured values. Trashed files are always excluded. `internal`
 * carries clauses only the gatekeeper's own lookups pass.
 */
export function buildDriveQuery(query: DriveFileQuery, internal: InternalDriveQuery = {}): string {
  let clauses = ["trashed = false"];
  if (query.mimeType?.trim()) {
    clauses.push(literalClause("mimeType", "=", query.mimeType.trim()));
  }
  let name = query.namePrefix?.trim();
  if (name) clauses.push(literalClause("name", "contains", name));
  if (query.name !== undefined) clauses.push(literalClause("name", "=", query.name));
  let fullText = query.fullTextContains?.trim();
  if (fullText) clauses.push(literalClause("fullText", "contains", fullText));
  let mimeTypes = query.mimeTypes?.map(value => value.trim()).filter(Boolean);
  if (mimeTypes?.length) {
    clauses.push(`(${mimeTypes.map(value => literalClause("mimeType", "=", value)).join(" or ")})`);
  }
  if (query.modifiedAfter) clauses.push(literalClause("modifiedTime", ">", query.modifiedAfter));
  if (query.modifiedBefore) clauses.push(literalClause("modifiedTime", "<", query.modifiedBefore));
  if (query.directParentIds !== undefined) {
    let parents = query.directParentIds.map(id => id.trim()).filter(Boolean);
    if (!parents.length) {
      throw new Error(
        "directParentIds must name at least one parent; omit it to read the whole binding.");
    }
    if (parents.length > MAX_QUERY_PARENTS) {
      throw new Error(`directParentIds accepts at most ${MAX_QUERY_PARENTS} parents.`);
    }
    let inParents = (id: string) => `'${escapeDriveQueryLiteral(id)}' in parents`;
    clauses.push(parents.length === 1 ? inParents(parents[0]) : `(${parents.map(inParents).join(" or ")})`);
  }
  if (query.sharedWithMe) clauses.push("sharedWithMe = true");
  if (query.excludeFolders) clauses.push(literalClause("mimeType", "!=", FOLDER_MIME_TYPE));
  if (internal.convertedFrom !== undefined) {
    clauses.push(`appProperties has { key='${CONVERTED_FROM_PROPERTY}' and value='${
      escapeDriveQueryLiteral(internal.convertedFrom)}' }`);
  }
  if (internal.sharedWith !== undefined) {
    let address = escapeDriveQueryLiteral(internal.sharedWith.address);
    clauses.push(internal.sharedWith.writers
      ? `'${address}' in writers` : `('${address}' in readers or '${address}' in writers)`);
  }
  return clauses.join(" and ");
}

type BatchAccessPart = { status: number; body: string };

/**
 * The inner HTTP response carried by one `multipart/mixed` part: a status line, headers, a blank
 * line, then the body.
 *
 * The body is located forward from the status line rather than taken as the part's last
 * blank-line-delimited chunk. A conforming emitter ends the body with a blank line before the next
 * boundary, so that chunk is empty, and reading it as the body turns every *successful* subrequest
 * into unparseable JSON. The status is read from the same match, so a body quoting a status line
 * cannot supply it either.
 */
function parseBatchPart(part: string): BatchAccessPart | undefined {
  let statusMatch = /HTTP\/1\.[01] (\d{3})/.exec(part);
  if (!statusMatch) return undefined;
  let afterStatus = part.slice(statusMatch.index);
  let headerEnd = /\r?\n\r?\n/.exec(afterStatus);
  return {
    status: Number(statusMatch[1]),
    body: headerEnd ? afterStatus.slice(headerEnd.index + headerEnd[0].length).trim() : "",
  };
}

/**
 * Split a Drive batch response and place each part by its echoed Content-ID.
 *
 * Google does not promise part order. These booleans gate observer admission, so a swapped pair
 * would let the wrong collaborator in (or lock the right one out). Refuse a missing or
 * unrecognised part rather than guessing.
 */
async function parseBatchAccessParts(
  response: Response, count: number,
): Promise<BatchAccessPart[]> {
  let contentType = response.headers.get("Content-Type") ?? "";
  let boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  let responseBoundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!responseBoundary) throw new Error("Invalid Google Drive batch response boundary");
  let text = await readBoundedText(
    response, MAX_BATCH_RESPONSE_BYTES, "Google Drive batch response was too large");
  let responseParts = text.split(`--${responseBoundary}`).filter(part => /HTTP\/1\.[01] \d{3}/.test(part));
  if (responseParts.length !== count) {
    throw new Error("Google Drive batch response did not contain one result per file");
  }
  let placed: Array<BatchAccessPart | undefined> = Array.from({ length: count });
  for (let part of responseParts) {
    let idMatch = /Content-ID:\s*<response-item-(\d+)>/i.exec(part);
    if (!idMatch) {
      throw new Error("Google Drive batch response part was missing a Content-ID");
    }
    let index = Number(idMatch[1]);
    if (index < 0 || index >= count || placed[index] !== undefined) {
      throw new Error("Google Drive batch response part had an unrecognised Content-ID");
    }
    let parsed = parseBatchPart(part);
    if (!parsed) throw new Error("Google Drive batch response part was missing a status line");
    placed[index] = parsed;
  }
  return placed.map(part => {
    if (part === undefined) {
      throw new Error("Google Drive batch response did not contain one result per file");
    }
    return part;
  });
}

function batchPartAllowed(part: BatchAccessPart): boolean {
  if (part.status >= 200 && part.status < 300) return true;
  let reason = googleErrorReasonFromText(part.body);
  if (part.status === 403 && reason === API_DISABLED_REASON) {
    throw new DriveApiDisabledError(
      "the Google Drive API is not enabled for this OAuth project");
  }
  if (part.status === 403 && reason !== undefined && ACCOUNT_WIDE_403_REASONS.has(reason)) {
    throw new Error("Google Drive batch subrequest failed: 403");
  }
  if (part.status === 403 || part.status === 404) return false;
  throw new Error(`Google Drive batch subrequest failed: ${part.status}`);
}

/** As {@link isInsufficientScope}, for a batch subrequest: the token lacks a scope it needs. */
function batchPartLacksScope(part: BatchAccessPart): boolean {
  return part.status === 403 && googleErrorReasonFromText(part.body) === "insufficientPermissions";
}

/** Google's limit on a comment's or reply's content, in bytes of UTF-8. */
export const MAX_COMMENT_BYTES = 4096;

/**
 * The Docs API's limit on a comment's or post's content, in bytes of UTF-8 ("UTF-8 code units"):
 * 2048 ASCII characters pass and 2049 are refused, as are 1025 two-byte ones.
 */
export const MAX_DOCS_COMMENT_BYTES = 2048;

/** Our own limit on the text a comment quotes or a suggested edit replaces, in characters. */
export const MAX_QUOTE_CHARS = 500;

/** Our own limit on the text a suggested edit puts in, in characters. */
export const MAX_REPLACEMENT_CHARS = 1000;

/** Bytes `text` takes in UTF-8, which is what {@link MAX_COMMENT_BYTES} counts. */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Refuses content Google would refuse, and content it would wrongly accept: an empty or
 * whitespace-only comment is created as an empty one. `what` names the content in the error, and
 * `maxBytes` is {@link MAX_DOCS_COMMENT_BYTES} for content sent through the Docs API.
 */
export function checkCommentContent(
  content: string, what: "comment" | "reply" | "note" = "comment", maxBytes = MAX_COMMENT_BYTES,
): void {
  if (!content.trim()) throw new Error(`The ${what} is empty.`);
  let bytes = utf8ByteLength(content);
  if (bytes > maxBytes) {
    let api = maxBytes === MAX_COMMENT_BYTES ? "Google Drive allows" : "Google Docs allows";
    // A reply through Docs is one to a directly bound Doc's comment, where every write has it.
    throw new Error(`The ${what} is ${bytes} bytes of UTF-8; ${api} at most ${maxBytes}${
      maxBytes === MAX_COMMENT_BYTES || what === "reply" ? ""
        : " on a comment that quotes a Doc or a suggestion's note"}.`);
  }
}

/**
 * Per-attempt budget for a Drive write. A comment write makes at most three attempts (the first,
 * one after an auth refresh, one after a reconnect changed the stored token).
 */
const WRITE_TIMEOUT_MS = 20_000;

/**
 * The longest a comment write's requests through Drive can take before it settles or is
 * abandoned, so a write not found this long after it began was not left in flight by that attempt.
 * A write through Docs has its own bound, `DOCS_WRITE_MAX_MS`.
 */
export const COMMENT_WRITE_MAX_MS = 3 * WRITE_TIMEOUT_MS;

/**
 * The longest an approval's own reads of Drive, beyond its scope proof, wait for Drive, all told,
 * however many requests or pages they take: an approval holds the binding's decisions until it
 * settles.
 */
export const APPROVAL_READ_MAX_MS = 30_000;

/** A comment's or reply's author, as Drive describes them to the connected account. */
export type DriveCommentAuthorRecord = {
  displayName: string;
  /** Whether the author is the connected account. */
  me: boolean;
};

/** One reply to a comment. A resolve with no text has content `""`. */
export type DriveReplyRecord = {
  id: string;
  content: string;
  author: DriveCommentAuthorRecord;
  createdTime: string;
  modifiedTime?: string;
  deleted: boolean;
  /** Set only on a reply that resolved or reopened its comment. */
  action?: "resolve" | "reopen";
};

/** One comment and its replies, as plain text: Drive derives `htmlContent`, which is never read. */
export type DriveCommentRecord = {
  id: string;
  content: string;
  /** The text of the file the comment is attached to, when Drive reports one. */
  quotedText?: string;
  author: DriveCommentAuthorRecord;
  createdTime: string;
  /** Bumped by every reply, so a later `startModifiedTime` lists the comment again. */
  modifiedTime?: string;
  /** Drive sends this only once a comment has been resolved; absent reads as unresolved. */
  resolved: boolean;
  deleted: boolean;
  replies: DriveReplyRecord[];
};

/** One page of comments. */
export type DriveCommentList = { comments: DriveCommentRecord[]; nextPageToken?: string };

/** One page of a comment's replies. */
export type DriveReplyList = { replies: DriveReplyRecord[]; nextPageToken?: string };

/**
 * Field masks for replies and comments. Each is the one mask its writes and its reads send: Drive
 * applies a write before it checks the mask, so an invalid one answers 400 having posted anyway.
 */
const REPLY_FIELDS = "id,content,author(displayName,me),createdTime,modifiedTime,deleted,action";
const COMMENT_FIELDS = "id,content,quotedFileContent,author(displayName,me),createdTime," +
  `modifiedTime,resolved,deleted,replies(${REPLY_FIELDS})`;

function parseCommentAuthor(value: unknown): DriveCommentAuthorRecord {
  if (!isRecord(value)) throw new Error("Invalid Google Drive comment author");
  return {
    displayName: optionalString(value.displayName, "comment author displayName") ?? "",
    me: optionalBoolean(value.me, "comment author me") ?? false,
  };
}

/** The fields comments and replies share. A deleted one comes without its content. */
function parseCommentCore(value: unknown, kind: string) {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id ||
      typeof value.createdTime !== "string") {
    throw new Error(`Invalid Google Drive ${kind} response`);
  }
  let modifiedTime = optionalString(value.modifiedTime, `${kind} modifiedTime`);
  return {
    value,
    core: {
      id: value.id,
      content: optionalString(value.content, `${kind} content`) ?? "",
      author: parseCommentAuthor(value.author),
      createdTime: value.createdTime,
      ...(modifiedTime === undefined ? {} : { modifiedTime }),
      deleted: optionalBoolean(value.deleted, `${kind} deleted`) ?? false,
    },
  };
}

function parseReply(raw: unknown): DriveReplyRecord {
  let { value, core } = parseCommentCore(raw, "reply");
  let action = value.action;
  if (action !== undefined && action !== "resolve" && action !== "reopen") {
    throw new Error("Invalid Google Drive reply action");
  }
  return { ...core, ...(action === undefined ? {} : { action }) };
}

/** The characters Drive's HTML names; every other one it escapes is written by number. */
const HTML_NAMED_REFERENCES: Readonly<Record<string, string>> = {
  amp: "&", quot: "\"", lt: "<", gt: ">",
};

/**
 * Text Drive escaped as HTML, each character reference turned back into its character. One pass,
 * so text that itself spelled a reference comes back as it was written.
 */
function decodeHtmlText(html: string): string {
  return html.replace(/&(?:(amp|quot|lt|gt)|#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6}));/g,
    (reference: string, name?: string, decimal?: string, hex?: string) => {
      if (name !== undefined) return HTML_NAMED_REFERENCES[name] ?? reference;
      let code = decimal !== undefined ? Number.parseInt(decimal, 10)
        : Number.parseInt(hex ?? "", 16);
      // A reference to no character stays as written.
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
        ? String.fromCodePoint(code) : reference;
    });
}

/**
 * The passage a comment is attached to, as text: Drive's `quotedFileContent.value`, unless it is
 * empty. Drive gives a selection's text escaped as HTML, and says so in `mimeType`.
 */
function quotedText(value: unknown): string | undefined {
  // Optional, and nothing a listing stands on: any other shape reads as no passage.
  if (!isRecord(value) || typeof value.value !== "string" || !value.value) return undefined;
  return value.mimeType === "text/html" ? decodeHtmlText(value.value) : value.value;
}

function parseComment(raw: unknown): DriveCommentRecord {
  let { value, core } = parseCommentCore(raw, "comment");
  if (value.replies !== undefined && !Array.isArray(value.replies)) {
    throw new Error("Invalid Google Drive comment replies");
  }
  let quoted = quotedText(value.quotedFileContent);
  return {
    ...core,
    ...(quoted === undefined ? {} : { quotedText: quoted }),
    resolved: optionalBoolean(value.resolved, "comment resolved") ?? false,
    replies: (value.replies ?? []).map(parseReply),
  };
}

/** A list response's `key` array, parsed item by item, and its continuation token. */
function parseListPage<K extends string, T>(
  body: unknown, key: K, parse: (value: unknown) => T,
): Record<K, T[]> & { nextPageToken?: string } {
  let raw = isRecord(body) ? body[key] ?? [] : undefined;
  if (!isRecord(body) || !Array.isArray(raw)) {
    throw new Error(`Invalid Google Drive ${key} list response`);
  }
  let nextPageToken = optionalString(body.nextPageToken, "nextPageToken");
  return {
    [key]: raw.map(parse), ...(nextPageToken ? { nextPageToken } : {}),
  } as Record<K, T[]> & { nextPageToken?: string };
}

/** A role a permission call may give or set: never ownership or a shared drive's manager roles. */
export type DriveGivableRole = "reader" | "commenter" | "writer";

/** Every role Drive lists a permission or one of its details with. */
export type DrivePermissionRole = DriveGivableRole | "fileOrganizer" | "organizer" | "owner";

/**
 * One source of a permission's access: given on the file itself, or inherited from a parent or
 * the shared drive.
 */
export type DrivePermissionDetail = {
  role: DrivePermissionRole;
  /** Not given on the file itself: marked inherited by Drive, or a shared drive's membership. */
  inherited: boolean;
  /** The item inherited access comes from, which Drive names only for items in a shared drive. */
  inheritedFrom?: string;
};

/** One grantee's access to a file, as Drive lists it. */
export type DrivePermissionRecord = {
  id: string;
  type: "user" | "group" | "domain" | "anyone";
  /** The effective role: the highest of `details`. */
  role: DrivePermissionRole;
  emailAddress?: string;
  domain?: string;
  displayName?: string;
  allowFileDiscovery?: boolean;
  /** The account behind it was deleted. */
  deleted: boolean;
  /** Never empty: a permission Drive sends without details has one, its `role`, not inherited. */
  details: DrivePermissionDetail[];
};

/** One page of a file's permissions. Those that belong to a view of the file are not among them. */
export type DrivePermissionList = { permissions: DrivePermissionRecord[]; nextPageToken?: string };

/** Access for {@link DriveApi.createPermission} to give: to whom, and at which role. */
export type DrivePermissionGrant = {
  type: DrivePermissionRecord["type"];
  role: DriveGivableRole;
  /** The address of a user or a group. */
  emailAddress?: string;
  /** The domain, when the grant is a domain's. */
  domain?: string;
  /** Whether a domain's or anyone's access can be found by searching. Absent reads as no. */
  allowFileDiscovery?: boolean;
};

/**
 * The one mask every permission read and write sends. Drive makes a write before it checks the
 * mask, and answers one it does not accept with a 400 having made the change, so the mask is a
 * constant, and `permissionDetails` is asked for whole, with no selection of its members. `view`
 * is in it only to tell a view's permission from the file's own.
 */
const PERMISSION_FIELDS =
  "id,type,role,emailAddress,domain,displayName,allowFileDiscovery,deleted,view,permissionDetails";

const PERMISSION_TYPES: ReadonlySet<string> = new Set(["user", "group", "domain", "anyone"]);
const GIVABLE_ROLES: ReadonlySet<string> = new Set(["reader", "commenter", "writer"]);
const PERMISSION_ROLES: ReadonlySet<string> =
  new Set([...GIVABLE_ROLES, "fileOrganizer", "organizer", "owner"]);

function isPermissionType(value: unknown): value is DrivePermissionRecord["type"] {
  return typeof value === "string" && PERMISSION_TYPES.has(value);
}

function isPermissionRole(value: unknown): value is DrivePermissionRole {
  return typeof value === "string" && PERMISSION_ROLES.has(value);
}

/**
 * Refuses a role above `writer` before a request is built, whatever the caller's types said: a
 * role read back from Drive, such as what a parent gives, can be a shared drive manager's.
 */
function requireGivableRole(role: string): void {
  if (!GIVABLE_ROLES.has(role)) throw new Error("Only reader, commenter or writer can be given.");
}

/**
 * One source of a permission's access. A detail of type `member` is a shared drive's membership,
 * never access given on the item, so it reads as inherited whatever its own flag says. Nothing
 * else of the type is kept.
 */
function parsePermissionDetail(value: unknown): DrivePermissionDetail {
  if (!isRecord(value) || !isPermissionRole(value.role) || typeof value.inherited !== "boolean") {
    throw new Error("Invalid Google Drive permission detail");
  }
  let inheritedFrom = optionalString(value.inheritedFrom, "permission detail inheritedFrom");
  return {
    role: value.role,
    inherited: value.inherited || value.permissionType === "member",
    ...(inheritedFrom ? { inheritedFrom } : {}),
  };
}

/**
 * One permission of a file, or `undefined` for one that belongs to a view of the file: that is
 * access to the view, not to the file, and Drive documents a role for it that no file permission
 * has, so it is left out before anything else of it is read. An expiry is never read.
 */
function parsePermission(value: unknown): DrivePermissionRecord | undefined {
  if (!isRecord(value)) throw new Error("Invalid Google Drive permission response");
  if (value.view !== undefined) return undefined;
  if (typeof value.id !== "string" || !value.id || !isPermissionType(value.type) ||
      !isPermissionRole(value.role)) {
    throw new Error("Invalid Google Drive permission response");
  }
  if (value.permissionDetails !== undefined && !Array.isArray(value.permissionDetails)) {
    throw new Error("Invalid Google Drive permission details");
  }
  let details = (value.permissionDetails ?? []).map(parsePermissionDetail);
  // An empty address, domain or name reads as none, as one Drive leaves out does.
  let emailAddress = optionalString(value.emailAddress, "permission emailAddress");
  let domain = optionalString(value.domain, "permission domain");
  let displayName = optionalString(value.displayName, "permission displayName");
  let allowFileDiscovery =
    optionalBoolean(value.allowFileDiscovery, "permission allowFileDiscovery");
  return {
    id: value.id,
    type: value.type,
    role: value.role,
    ...(emailAddress ? { emailAddress } : {}),
    ...(domain ? { domain } : {}),
    ...(displayName ? { displayName } : {}),
    ...(allowFileDiscovery === undefined ? {} : { allowFileDiscovery }),
    deleted: optionalBoolean(value.deleted, "permission deleted") ?? false,
    details: details.length ? details : [{ role: value.role, inherited: false }],
  };
}

/** The permission a write answered with. One that belongs to a view cannot be what a write made. */
function parseWrittenPermission(value: unknown): DrivePermissionRecord {
  let permission = parsePermission(value);
  if (!permission) throw new Error("Invalid Google Drive permission response");
  return permission;
}

/** Reasons a 403 gives for a write Drive would take later. */
const WRITE_RATE_LIMIT_REASONS: ReadonlySet<string> =
  new Set([...RATE_LIMIT_REASONS, "sharingRateLimitExceeded"]);

/**
 * What a failed Drive write proves about whether it took effect.
 *
 * - `absent`: Drive refused it before changing anything (an invisible file, comment or permission,
 *   a missing permission or scope, content over Google's limit, an organization's rule), so it is
 *   safe to give up.
 * - `rateLimited`: nothing was changed, and the same write may succeed later.
 * - `unauthorized`: the write's token was not accepted. Nothing was changed, and the write is
 *   worth approving again under the account's token as it is by then.
 * - `unknown`: anything else. Drive can make a write and still answer 400, and a 5xx, a network
 *   failure or an unreadable success leaves the outcome open too, so the write must be looked for
 *   before it is sent again.
 */
export type DriveWriteFailure = "absent" | "rateLimited" | "unauthorized" | "unknown";

/**
 * Classifies an error thrown by a Drive write. `repeatable` says the same call can be made again
 * at Google without a second effect (a permission or a parent, not a comment): for such a write a
 * 400 is a refusal, since reading it wrongly costs a wrong failure and never a second change. One
 * 400 is not: Google answers `invalidParameter` for a response mask it does not accept after it
 * has made the write, so that reason leaves the outcome open for every write. For a write that
 * cannot be repeated, so does any 400. A 401 is `unauthorized` for every write: Google
 * authenticates before it acts, so its token was refused before anything was made
 * (https://developers.google.com/workspace/drive/api/guides/handle-errors#authError), and the
 * write is worth approving again under the account's token as it is by then. An approval sends
 * under the one token it verified the account with, which is not refreshed when Drive refuses it.
 */
export function driveWriteFailure(
  error: unknown, options: { repeatable: boolean },
): DriveWriteFailure {
  if (error instanceof DriveApiDisabledError) return "absent";
  if (!(error instanceof DriveApiRequestError)) return "unknown";
  let { status, reason } = error;
  let rateLimited = status === 403 && reason !== undefined && WRITE_RATE_LIMIT_REASONS.has(reason);
  if (status === 429 || rateLimited) return "rateLimited";
  // Google authenticates and authorizes before it acts. A 401 is a refused token; a 403 a refused
  // permission or scope, an invisible file, an organization's rule, or
  // `commentLengthLimitExceeded`; a 404 an absent file, comment or permission.
  if (status === 401) return "unauthorized";
  if (status === 403 || status === 404) return "absent";
  if (status === 400 && options.repeatable && reason !== "invalidParameter") return "absent";
  return "unknown";
}

export class DriveApi {
  constructor(private getAccessToken: AccessTokenProvider) {}

  /**
   * One page of matching files, most recently modified first by default, given up on when
   * `signal` aborts. `internal` adds clauses only the gatekeeper's own lookups pass.
   */
  async listFiles(
    options: DriveListFilesOptions = {}, signal?: AbortSignal, internal: InternalDriveQuery = {},
  ): Promise<DriveFileList> {
    let params = new URLSearchParams({
      q: buildDriveQuery(options, internal),
      pageSize: String(options.pageSize ?? 100),
      fields: DRIVE_FILE_FIELDS,
      spaces: "drive",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
    });
    if (options.orderBy !== null) params.set("orderBy", options.orderBy ?? "modifiedTime desc");
    if (options.pageToken) params.set("pageToken", options.pageToken);
    let corpus = options.corpus ?? { kind: "user" };
    params.set("corpora", corpus.kind);
    if (corpus.kind === "drive") params.set("driveId", corpus.driveId);
    let body = await this.#getUnknown("/files", params, signal);
    if (!isRecord(body)) throw new Error("Invalid Google Drive file-list response");
    // A cross-corpus search Drive could not finish is indistinguishable from a complete one.
    if (optionalBoolean(body.incompleteSearch, "incompleteSearch")) {
      throw new Error("Google Drive could not complete this search. Try again.");
    }
    let files: DriveFile[] = [];
    if (body.files !== undefined) {
      if (!Array.isArray(body.files)) throw new Error("Invalid Google Drive file-list response");
      files = body.files.map(parseDriveFile);
    }
    let nextPageToken = optionalString(body.nextPageToken, "nextPageToken");
    return { files, ...(nextPageToken ? { nextPageToken } : {}) };
  }

  /** Current metadata for one file. */
  async getFile(fileId: string): Promise<DriveFile> {
    let params = new URLSearchParams({ fields: DRIVE_FILE_ITEM_FIELDS, supportsAllDrives: "true" });
    return parseDriveFile(await this.#getUnknown(`/files/${encodeURIComponent(fileId)}`, params));
  }

  /**
   * Whether one file's owner or administrator forbids its readers, and its editors, to download,
   * print or copy it: `copyRequiresWriterPermission`, and the effective download restrictions,
   * which an organization's policy can set too.
   */
  async getDownloadRestrictions(fileId: string): Promise<{ forReaders: boolean; forWriters: boolean }> {
    requireDriveFileId(fileId);
    let params = new URLSearchParams({
      fields: "copyRequiresWriterPermission,downloadRestrictions(effectiveDownloadRestrictionWithContext)",
      supportsAllDrives: "true",
    });
    let body = await this.#getUnknown(`/files/${encodeURIComponent(fileId)}`, params);
    if (!isRecord(body)) throw new Error("Invalid Google Drive file response");
    let effective = isRecord(body.downloadRestrictions) &&
      isRecord(body.downloadRestrictions.effectiveDownloadRestrictionWithContext)
      ? body.downloadRestrictions.effectiveDownloadRestrictionWithContext : {};
    let forWriters = optionalBoolean(effective.restrictedForWriters, "restrictedForWriters") === true;
    return {
      forReaders: forWriters || optionalBoolean(effective.restrictedForReaders, "restrictedForReaders") === true ||
        optionalBoolean(body.copyRequiresWriterPermission, "copyRequiresWriterPermission") === true,
      forWriters,
    };
  }

  /**
   * An ID Drive reserves for a file this account creates, which makes the create safe to resend,
   * given up on when `signal` aborts.
   */
  async generateFileId(signal?: AbortSignal): Promise<string> {
    let body = await this.#getUnknown(
      "/files/generateIds", new URLSearchParams({ count: "1", space: "drive" }), signal);
    let id = isRecord(body) && Array.isArray(body.ids) ? body.ids[0] : undefined;
    if (typeof id !== "string") throw new Error("Invalid Google Drive generated ID response");
    return id;
  }

  /**
   * Makes an empty folder named `name` in folder `parentId` under `id`, from generateFileId(), and
   * returns whether this request made it. Drive answers a create under an ID already used with 409
   * and makes nothing, so a lost response is replayed and a caller may send it again; false means
   * an earlier request made the folder, which may since have been trashed or deleted.
   */
  async createFolder(name: string, parentId: string, id: string): Promise<boolean> {
    let params = new URLSearchParams({ fields: "id", supportsAllDrives: "true" });
    let response = await fetchWithAuthRetry(`${DRIVE_API_BASE}/files?${params}`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ id, name, mimeType: FOLDER_MIME_TYPE, parents: [parentId] }),
    }, this.getAccessToken, { idempotent: true });
    if (response.status !== 409 && !response.ok) throw await driveError(response);
    await response.body?.cancel();
    return response.ok;
  }

  /**
   * Adds folder `parentId` to file `fileId`'s parents and removes `removeParentIds`. Never replayed
   * on a 5xx or a network error, so a caller whose reply was lost reads the parents again.
   */
  async moveFile(fileId: string, parentId: string, removeParentIds: readonly string[]): Promise<void> {
    let params = new URLSearchParams({ addParents: parentId, fields: "id", supportsAllDrives: "true" });
    if (removeParentIds.length > 0) params.set("removeParents", removeParentIds.join(","));
    let response = await fetchWithAuthRetry(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?${params}`,
      { method: "PATCH", headers: { "Content-Type": "application/json" }, body: "{}" },
      this.getAccessToken);
    if (!response.ok) throw await driveError(response);
    await response.body?.cancel();
  }

  /** One page of the shared drives this account is a member of. */
  async listSharedDrives(options: { pageSize?: number; pageToken?: string } = {}):
      Promise<DriveSharedDriveList> {
    let params = new URLSearchParams({
      pageSize: String(options.pageSize ?? 100),
      fields: "nextPageToken,drives(id,name,capabilities(canAddChildren))",
    });
    if (options.pageToken) params.set("pageToken", options.pageToken);
    let body = await this.#getUnknown("/drives", params);
    let rawDrives = isRecord(body) ? body.drives ?? [] : undefined;
    if (!isRecord(body) || !Array.isArray(rawDrives)) {
      throw new Error("Invalid Google Drive shared-drive list response");
    }
    let drives = rawDrives.map((drive: unknown): DriveSharedDrive => {
      if (!isRecord(drive) || typeof drive.id !== "string" || typeof drive.name !== "string") {
        throw new Error("Invalid Google Drive shared drive");
      }
      let { canAddChildren } = optionalCapabilities(drive.capabilities) ?? {};
      return { id: drive.id, name: drive.name, ...(canAddChildren === undefined ? {} : { canAddChildren }) };
    });
    let nextPageToken = optionalString(body.nextPageToken, "nextPageToken");
    return { drives, ...(nextPageToken ? { nextPageToken } : {}) };
  }

  /**
   * One file's content as a stream, of whatever size. Nothing is buffered: the caller pulls the
   * body through, and cancels it to stop the download.
   */
  async openDownload(fileId: string): Promise<ReadableStream<Uint8Array>> {
    let response = await this.#fetchMedia(fileId, {}, DOWNLOAD_TIMEOUT_MS);
    return response.body ?? new ReadableStream({ start: controller => controller.close() });
  }

  /**
   * One file's content from `offset`, as a stream nothing has yet been read from: this resolves
   * once Drive begins its answer, and nothing is buffered. Never from anywhere else: a whole-file
   * answer is taken only for a range from the start, and any other misplaced answer is refused.
   * The answer can run past the range, as a whole-file one does, so the caller takes the bytes it
   * asked for. `length` is how many a ranged answer says it carries, and `fileSize` the size of
   * the file they come from, when Drive says.
   *
   * Only the wait for the answer to begin is timed. Its body is read at the caller's pace, for as
   * long as a file of any size takes, so the caller times a body that stalls and cancels it to
   * stop the download.
   */
  async downloadRange(
    fileId: string, offset: number, length: number,
  ): Promise<{ content: ReadableStream<Uint8Array>; length?: number; fileSize?: number }> {
    let response = await beginTimed(signal => this.#fetchMedia(fileId, {
      headers: { Range: `bytes=${offset}-${offset + length - 1}` }, signal,
    }));
    let range = response.status === 206
      ? CONTENT_RANGE.exec(response.headers.get("Content-Range") ?? "")
      : undefined;
    let start = response.status === 206 ? range?.[1] : "0";
    if (start === undefined || Number(start) !== offset) {
      await response.body?.cancel();
      throw new Error("Google Drive did not return the requested byte range.");
    }
    let content = response.body ?? new ReadableStream({ start: controller => controller.close() });
    // A whole-file answer's length is the file's size, unless it was encoded in transit.
    let total = range ? range[3]
      : response.headers.has("Content-Encoding") ? null : response.headers.get("Content-Length");
    return {
      content,
      ...range ? { length: Number(range[2]) - offset + 1 } : {},
      ...total == null || total === "*" ? {} : { fileSize: Number(total) },
    };
  }

  /**
   * A Google Docs, Sheets or Slides file's content exported as `mimeType`, as a stream nothing has
   * yet been read from: this resolves once Drive begins its answer, and nothing is buffered. Drive
   * refuses an export of more than 10 MB with `exportSizeLimitExceeded`. Only the wait for the
   * answer to begin is timed, as for {@link downloadRange}, and with it a refusal's body, which is
   * read for its reason.
   */
  async openExport(fileId: string, mimeType: string): Promise<ReadableStream<Uint8Array>> {
    requireDriveFileId(fileId);
    let params = new URLSearchParams({ mimeType });
    let response = await beginTimed(async signal => {
      let answer = await fetchWithAuthRetry(
        `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}/export?${params}`, { signal },
        this.getAccessToken);
      if (!answer.ok) throw await driveError(answer);
      return answer;
    });
    return response.body ?? new ReadableStream({ start: controller => controller.close() });
  }

  /**
   * Drive's successful answer to a download of one file's content; any other is thrown. With
   * `timeoutMs`, the whole answer is timed, its body included.
   */
  async #fetchMedia(fileId: string, init: RequestInit = {}, timeoutMs?: number): Promise<Response> {
    requireDriveFileId(fileId);
    let params = new URLSearchParams({ alt: "media", supportsAllDrives: "true" });
    let response = await fetchWithAuthRetry(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?${params}`, init,
      this.getAccessToken, timeoutMs === undefined ? {} : { timeoutMs });
    if (!response.ok) throw await driveError(response);
    return response;
  }

  /** Whether the connected account may edit a file's content, as Drive reports it. */
  async canEdit(fileId: string): Promise<boolean> {
    let params = new URLSearchParams({ fields: "capabilities(canEdit)", supportsAllDrives: "true" });
    let body = await this.#getUnknown(`/files/${encodeURIComponent(fileId)}`, params);
    let capabilities = isRecord(body) ? body.capabilities : undefined;
    if (capabilities !== undefined && !isRecord(capabilities)) {
      throw new Error("Invalid Google Drive file capabilities");
    }
    return optionalBoolean(capabilities?.canEdit, "file capabilities") === true;
  }

  /** What converting `fileId` needs to know about it, given up on when `signal` aborts. */
  async getConversionSource(fileId: string, signal?: AbortSignal): Promise<DriveConversionSource> {
    let params = new URLSearchParams({ fields: CONVERSION_SOURCE_FIELDS, supportsAllDrives: "true" });
    return parseConversionSource(
      await this.#getUnknown(`/files/${encodeURIComponent(fileId)}`, params, signal));
  }

  /** A copy {@link copyAsNative} may have made, with the app properties that say what from. */
  async getConvertedCopy(fileId: string): Promise<DriveConvertedCopy> {
    let params = new URLSearchParams({ fields: CONVERTED_COPY_FIELDS, supportsAllDrives: "true" });
    return parseConvertedCopy(await this.#getUnknown(`/files/${encodeURIComponent(fileId)}`, params));
  }

  /**
   * Untrashed native copies of `sourceId` this OAuth client made that the account can edit, newest
   * first. App properties are private to the client that set them, so another app's copies never
   * match; they are not private to a user, so a copy another user of this client made in a folder
   * the account can see may match too. Edit access only ensures that edits to the copy work.
   */
  async findConvertedCopies(sourceId: string, nativeMimeType: string): Promise<DriveConvertedCopy[]> {
    let params = new URLSearchParams({
      q: buildDriveQuery({ mimeType: nativeMimeType }, { convertedFrom: sourceId }),
      pageSize: "10",
      orderBy: "createdTime desc",
      fields: `files(${CONVERTED_COPY_FIELDS})`,
      spaces: "drive",
      corpora: "allDrives",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
    });
    let body = await this.#getUnknown("/files", params);
    if (!isRecord(body)) throw new Error("Invalid Google Drive file-list response");
    if (body.files === undefined) return [];
    if (!Array.isArray(body.files)) throw new Error("Invalid Google Drive file-list response");
    return body.files.map(parseConvertedCopy).filter(copy =>
      copy.appProperties?.[CONVERTED_FROM_PROPERTY] === sourceId &&
      copy.mimeType === nativeMimeType && copy.trashed !== true && copy.canEdit === true);
  }

  /**
   * A live shortcut to `targetId` directly in folder `folderId`, listed in `corpus`, the corpus
   * that folder is listed in; `undefined` when there is none. Drive cannot search by a shortcut's
   * target, so this pages through the folder's shortcuts alone. The caller proves what it answers.
   */
  async findShortcut(
    folderId: string, targetId: string, corpus: DriveCorpus,
  ): Promise<DriveScopeNode | undefined> {
    let pageToken: string | undefined;
    do {
      let params = new URLSearchParams({
        q: buildDriveQuery({ mimeType: SHORTCUT_MIME_TYPE, directParentIds: [folderId] }),
        pageSize: "1000",
        fields: `nextPageToken,files(${SHORTCUT_NODE_FIELDS})`,
        spaces: "drive",
        corpora: corpus.kind,
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
      });
      if (corpus.kind === "drive") params.set("driveId", corpus.driveId);
      if (pageToken) params.set("pageToken", pageToken);
      let body = await this.#getUnknown("/files", params);
      if (!isRecord(body)) throw new Error("Invalid Google Drive file-list response");
      if (body.files !== undefined && !Array.isArray(body.files)) {
        throw new Error("Invalid Google Drive file-list response");
      }
      for (let value of (body.files ?? []) as unknown[]) {
        if (!isRecord(value) || typeof value.id !== "string") {
          throw new Error("Invalid Google Drive file-list response");
        }
        let node = scopeNodeFrom(value, value.id);
        if (node.shortcutTargetId === targetId) return node;
      }
      pageToken = optionalString(body.nextPageToken, "nextPageToken");
    } while (pageToken);
    return undefined;
  }

  /** Whether the connected account may add files to folder `folderId`, as Drive reports it. */
  async canAddChildren(folderId: string): Promise<boolean> {
    let params = new URLSearchParams({
      fields: "capabilities(canAddChildren)", supportsAllDrives: "true",
    });
    let body = await this.#getUnknown(`/files/${encodeURIComponent(folderId)}`, params);
    let capabilities = isRecord(body) ? body.capabilities : undefined;
    if (capabilities !== undefined && !isRecord(capabilities)) {
      throw new Error("Invalid Google Drive file capabilities");
    }
    return optionalBoolean(capabilities?.canAddChildren, "file capabilities") === true;
  }

  /**
   * The largest file, in bytes, Drive converts into native `mimeType`, if it says, given up on
   * when `signal` aborts.
   */
  async getMaxImportSize(mimeType: string, signal?: AbortSignal): Promise<number | undefined> {
    let body = await this.#getUnknown(
      "/about", new URLSearchParams({ fields: "maxImportSizes" }), signal);
    let sizes = isRecord(body) ? body.maxImportSizes : undefined;
    if (!isRecord(sizes)) return undefined;
    let size = Number(optionalString(sizes[mimeType], "maxImportSizes"));
    return Number.isSafeInteger(size) && size > 0 ? size : undefined;
  }

  /**
   * Uploads `file`, of type `contentType`: as a new file with the metadata `target.create` gives
   * (a Google-native `mimeType` has Drive convert it into that type), or as the new content of file
   * `target.replace`, which keeps its ID, name, sharing and version history. Returns the file Drive
   * made or replaced. With `create.id`, from generateFileId(), the file is made under that ID:
   * Drive answers a create under an ID already used with 409 and makes nothing, so `undefined`
   * means an earlier upload made it.
   *
   * A new file is made with `ignoreDefaultVisibility` unless `target.domainDefaultVisibility` is
   * set, so that it takes only the sharing of the folder it goes into: "Domain administrators can
   * choose to make all uploaded files visible to the domain by default; this parameter bypasses
   * that behavior for the request. Permissions are still inherited from parent folders."
   * (https://developers.google.com/workspace/drive/api/reference/rest/v3/files/create)
   *
   * It goes through an upload session, a chunk at a time, so only a chunk is held in memory and a
   * lost reply is recovered by asking the session what it holds: sending again never makes a second
   * file. Nothing is made or changed until the last chunk arrives: opening a session makes no file,
   * which exists once all its content is uploaded
   * (https://developers.google.com/workspace/drive/api/guides/manage-uploads#resumable). So
   * `beforeCommit` is awaited immediately before each request that can complete the file, the
   * last chunk and any resend of it, and a check of what the upload may reach made there holds
   * when the file is made; `uncommit` is called whenever Drive's answer then shows that none of
   * them made it: a 308 that leaves bytes out, or a 404 or 410 to one of them that no earlier
   * answer left in doubt. Any failure, its own too, cancels `file` and abandons the session.
   */
  async upload(
    file: ReadableStream<Uint8Array>, contentType: string, target: DriveUploadTarget,
    beforeCommit?: () => Promise<unknown>, uncommit?: () => void,
  ): Promise<DriveMadeFile | undefined> {
    let params = new URLSearchParams({ uploadType: "resumable", supportsAllDrives: "true", fields: MADE_FILE_FIELDS });
    let replace = "replace" in target ? target.replace : undefined;
    let create = "create" in target ? target.create : undefined;
    if ("create" in target && !target.domainDefaultVisibility) params.set("ignoreDefaultVisibility", "true");
    let asked = replace ?? create?.id;
    let session: string | undefined;
    let proofFailed = false;
    try {
      if (asked !== undefined) requireDriveFileId(asked);
      for (let parent of create?.parents ?? []) requireDriveFileId(parent);
      let path = replace === undefined ? "/files" : `/files/${encodeURIComponent(replace)}`;
      // Opening a session makes no file, so it is safe to send again.
      let opened = await fetchWithAuthRetry(`${DRIVE_UPLOAD_BASE}${path}?${params}`, {
        method: replace === undefined ? "POST" : "PATCH",
        headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": contentType },
        body: JSON.stringify(create ?? {}),
      }, this.getAccessToken, { idempotent: true, timeoutMs: UPLOAD_CHUNK_TIMEOUT_MS });
      if (!opened.ok) throw await driveError(opened);
      let location = opened.headers.get("Location");
      if (!location?.startsWith(`${DRIVE_UPLOAD_BASE}/`)) throw new Error("Google Drive did not open an upload session");
      session = location;

      let chunk = new Uint8Array(UPLOAD_CHUNK_BYTES);
      let filled = 0;
      let sent = 0;
      for await (let bytes of file) {
        for (let offset = 0; offset < bytes.length;) {
          // A full chunk is sent only once more follows it, so the last one always carries the total.
          if (filled === chunk.length) {
            await putUploadChunk(session, chunk, sent);
            sent += filled;
            filled = 0;
          }
          let taken = bytes.subarray(offset, offset + chunk.length - filled);
          chunk.set(taken, filled);
          filled += taken.length;
          offset += taken.length;
        }
      }
      // Only Drive's answer to the upload says a reserved ID is taken, never the proof before it.
      let proof = beforeCommit && (() => beforeCommit().catch((error: unknown) => {
        proofFailed = true;
        throw error;
      }));
      let made = parseDriveJson((await putUploadChunk(
        session, chunk.subarray(0, filled), sent, sent + filled, proof, uncommit))!, "response");
      if (!isRecord(made) || typeof made.id !== "string" || (asked !== undefined && made.id !== asked)) {
        throw new Error("Google Drive answered an upload with another file than the one asked for");
      }
      return madeFile(made.id, made.mimeType);
    } catch (error) {
      // Stops the file being produced, and the session, which is awaited so that it is sent at all.
      void file.cancel(error).catch(() => {});
      if (session) await fetch(session, { method: "DELETE", signal: AbortSignal.timeout(5_000) }).catch(() => {});
      if (!proofFailed && create?.id !== undefined && error instanceof DriveApiRequestError &&
        error.status === 409) {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * Copies `fileId` into a file of native `mimeType`, which Drive converts, in folder `parents`.
   * The folder is always named: Drive gives a copy without parents the original's.
   *
   * Never replayed on a 5xx or a network error: a lost response may still have made a copy, and a
   * replay would make a second. {@link findConvertedCopies} is the recovery.
   */
  async copyAsNative(fileId: string, copy: {
    name: string;
    mimeType: string;
    parents: string[];
    appProperties: Record<string, string>;
  }): Promise<DriveConvertedCopy> {
    let params = new URLSearchParams({ supportsAllDrives: "true", fields: CONVERTED_COPY_FIELDS });
    let response = await fetchWithAuthRetry(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}/copy?${params}`,
      {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          name: copy.name,
          mimeType: copy.mimeType,
          parents: copy.parents,
          appProperties: copy.appProperties,
        }),
      },
      this.getAccessToken);
    if (!response.ok) throw await driveError(response);
    let text = await readBoundedText(
      response, MAX_JSON_RESPONSE_BYTES, "Google Drive response was too large");
    let made = parseConvertedCopy(parseDriveJson(text, "response"));
    if (made.mimeType !== copy.mimeType) {
      throw new Error("Google Drive made a copy of a different type than was asked for");
    }
    return made;
  }

  /**
   * Converts `source` into a native file named `name`, beside the original when its folder takes
   * new files and in My Drive's root otherwise, tagged with the app properties that let a later
   * lookup find it.
   *
   * The folder is chosen from its `canAddChildren`, not from a failed copy, and always named: a
   * copy without parents would inherit the original's. A source larger than Drive imports into
   * `mimeType` is refused before anything is copied; when Drive's limit cannot be read, the copy
   * is attempted and Drive decides.
   */
  async makeNativeCopy(source: DriveConversionSource, name: string, mimeType: string)
      : Promise<{ copy: DriveConvertedCopy; location: DriveCopyLocation }> {
    let size = source.size === undefined ? NaN : Number(source.size);
    if (Number.isFinite(size)) {
      let max = await this.getMaxImportSize(mimeType).catch((error: unknown) => {
        logger.warn("could not read Drive's import size limit; copying without the check", {
          event: "google.office.import-size.unavailable", fileId: source.id,
          ...(error instanceof DriveApiRequestError ? {
            httpStatus: error.status, ...(error.reason ? { providerReasons: [error.reason] } : {}),
          } : { error }),
        });
        return undefined;
      });
      if (max !== undefined && size > max) {
        throw new Error(
          `This file is ${megabytes(size)} MB, larger than the ${megabytes(max)} MB Google Drive ` +
          "converts into this format.");
      }
    }
    let parent = source.parents?.[0];
    let besideOriginal = parent !== undefined && await this.canAddChildren(parent).catch(() => false);
    let copy = await this.copyAsNative(source.id, {
      name,
      mimeType,
      parents: [besideOriginal ? parent! : MY_DRIVE_ROOT],
      appProperties: {
        [CONVERTED_FROM_PROPERTY]: source.id,
        ...(source.modifiedTime ? { [SOURCE_MODIFIED_PROPERTY]: source.modifiedTime } : {}),
      },
    });
    return { copy, location: besideOriginal ? "besideOriginal" : "myDrive" };
  }

  /**
   * Copies `fileId` into the one folder `copy.parents` names, named `copy.name`; with `mimeType`,
   * converted to that native type. With `id`, from generateFileId(), the copy is made under that ID:
   * Drive answers a copy under an ID already used with 409 and makes nothing, so a request whose
   * answer was lost can be sent again, and `undefined` means an earlier request made it. Drive takes
   * no such ID for a copy that is or becomes a Google Docs, Sheets or Slides file; its
   * `appProperties` are how {@link findByToken} finds a copy a lost answer may still have made.
   * Drive patches those over the file's own: a property left out is kept from the file, and one set
   * to `null` is cleared. Each request has a write's timeout, so a stalled copy releases the
   * approval that sent it, and is sent once: a copy is sent again only by a later approval, after
   * it proves again that the folder is still the binding's, which a resend here would skip.
   *
   * Sent with `ignoreDefaultVisibility`, so that a domain's default of making new files visible to
   * the domain is not applied, and the copy has only the access it inherits from its folder:
   * https://developers.google.com/workspace/drive/api/reference/rest/v3/files/copy
   */
  async copyFile(fileId: string, copy: {
    name: string;
    parents: [string];
    id?: string;
    mimeType?: string;
    appProperties?: Record<string, string | null>;
  }): Promise<DriveMadeFile | undefined> {
    requireDriveFileId(fileId);
    requireDriveFileId(copy.parents[0]);
    if (copy.id !== undefined) requireDriveFileId(copy.id);
    let params = new URLSearchParams({
      supportsAllDrives: "true", ignoreDefaultVisibility: "true", fields: MADE_FILE_FIELDS,
    });
    let response = await fetchWithAuthRetry(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}/copy?${params}`,
      {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(copy.id === undefined ? {} : { id: copy.id }),
          name: copy.name,
          parents: copy.parents,
          ...(copy.mimeType === undefined ? {} : { mimeType: copy.mimeType }),
          ...(copy.appProperties === undefined ? {} : { appProperties: copy.appProperties }),
        }),
      },
      this.getAccessToken, { retries: 1, timeoutMs: WRITE_TIMEOUT_MS });
    if (copy.id !== undefined && response.status === 409) {
      await response.body?.cancel();
      return undefined;
    }
    if (!response.ok) throw await driveError(response);
    let text = await readBoundedText(
      response, MAX_JSON_RESPONSE_BYTES, "Google Drive response was too large");
    let made = parseDriveJson(text, "response");
    if (!isRecord(made) || typeof made.id !== "string" ||
        (copy.id !== undefined && made.id !== copy.id)) {
      throw new Error("Google Drive answered a copy with another file than the one asked for");
    }
    return madeFile(made.id, made.mimeType);
  }

  /**
   * The file whose app property `property` holds `token`, searched for in `corpus`, the corpus of
   * the folder the copy or upload went into when it was queued, or `undefined` when Drive shows
   * none. App properties are private to the client that set them, and the token is random, so only
   * the copy or upload made with it can match, wherever it is found. A file in the trash is found
   * too: it proves the file was made. Drive's search is updated some time after a file is made, so
   * not finding it proves nothing. Every page is read: Drive may answer one short, or empty, before
   * the last
   * (https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list).
   *
   * A shared drive's corpus that misses it, or that Drive refuses because the account is not the
   * drive's member (https://developers.google.com/workspace/drive/api/guides/handle-errors#teamDriveMembershipRequired),
   * is followed by the account's own, which with `includeItemsFromAllDrives` spans the files it
   * has reached in every drive
   * (https://developers.google.com/workspace/drive/api/guides/enable-shareddrives#search-for-content-on-a-shared-drive):
   * the folder may have moved to another shared drive since
   * (https://support.google.com/a/users/answer/12380484?hl=en#moves), or be shared with an account
   * that is not the drive's member. The whole search is given up on when `signal` aborts.
   */
  async findByToken(
    property: TokenProperty, token: string, corpus: DriveCorpus, signal?: AbortSignal,
  ): Promise<DriveMadeFile | undefined> {
    if (corpus.kind === "drive") {
      let found = await this.#findByTokenIn(property, token, corpus, signal).catch((error: unknown) => {
        if (!membershipRequired(error)) throw error;
        return undefined;
      });
      if (found) return found;
    }
    return this.#findByTokenIn(
      property, token, corpus.kind === "drive" ? { kind: "user" } : corpus, signal);
  }

  /** {@link findByToken}'s search of one corpus. */
  async #findByTokenIn(
    property: TokenProperty, token: string, corpus: DriveCorpus, signal: AbortSignal | undefined,
  ): Promise<DriveMadeFile | undefined> {
    let pageToken: string | undefined;
    do {
      let params = new URLSearchParams({
        q: `appProperties has { key='${property}' and value='${escapeDriveQueryLiteral(token)}' }`,
        pageSize: "2",
        fields: `nextPageToken,files(${MADE_FILE_FIELDS},appProperties)`,
        spaces: "drive",
        corpora: corpus.kind,
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
      });
      if (corpus.kind === "drive") params.set("driveId", corpus.driveId);
      if (pageToken) params.set("pageToken", pageToken);
      let body = await this.#getUnknown("/files", params, signal);
      if (!isRecord(body)) throw new Error("Invalid Google Drive file-list response");
      if (body.files !== undefined && !Array.isArray(body.files)) {
        throw new Error("Invalid Google Drive file-list response");
      }
      for (let file of (body.files ?? []) as unknown[]) {
        if (!isRecord(file) || typeof file.id !== "string") {
          throw new Error("Invalid Google Drive file-list response");
        }
        if (optionalAppProperties(file.appProperties)?.[property] !== token) continue;
        return madeFile(file.id, file.mimeType);
      }
      pageToken = optionalString(body.nextPageToken, "nextPageToken");
    } while (pageToken);
    return undefined;
  }

  /**
   * The live files named exactly `name` directly in folder `folderId`, searched in `corpus`, the
   * one the folder is listed in, from every page of the search, since Drive may answer a short or
   * an empty page before the end. Not every drive: Drive may leave a search of all drives
   * incomplete, which {@link listFiles} refuses
   * (https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list). A shared
   * drive's corpus Drive refuses an account that is not the drive's member, as it may be of a
   * folder shared with it directly, is followed by the account's own, as {@link findByToken}'s
   * is. Drive's search is updated some time after a file is made or renamed, so one made a moment
   * ago may be missing. The whole search is given up on when `signal` aborts.
   */
  async findNamed(
    folderId: string, name: string, corpus: DriveCorpus, signal?: AbortSignal,
  ): Promise<DriveFile[]> {
    requireDriveFileId(folderId);
    return this.#findNamedIn(folderId, name, corpus, signal).catch((error: unknown) => {
      if (corpus.kind !== "drive" || !membershipRequired(error)) throw error;
      return this.#findNamedIn(folderId, name, { kind: "user" }, signal);
    });
  }

  /** {@link findNamed}'s search of one corpus. */
  async #findNamedIn(
    folderId: string, name: string, corpus: DriveCorpus, signal: AbortSignal | undefined,
  ): Promise<DriveFile[]> {
    let named: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      let page = await this.listFiles({
        directParentIds: [folderId], name, pageSize: 10, orderBy: null, corpus,
        ...(pageToken === undefined ? {} : { pageToken }),
      }, signal);
      named.push(...page.files.filter(file => file.name === name));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return named;
  }

  /**
   * Which version of its content file `fileId` holds now, as a replacement records and checks it,
   * given up on when `signal` aborts.
   */
  async getContentVersion(fileId: string, signal?: AbortSignal): Promise<DriveContentVersion> {
    requireDriveFileId(fileId);
    let params = new URLSearchParams({ fields: CONTENT_VERSION_FIELDS, supportsAllDrives: "true" });
    let body = await this.#getUnknown(`/files/${encodeURIComponent(fileId)}`, params, signal);
    if (!isRecord(body) || typeof body.id !== "string") throw new Error("Invalid Google Drive file response");
    let version: DriveContentVersion = { id: body.id };
    for (let field of ["headRevisionId", "sha256Checksum", "size", "modifiedTime"] as const) {
      let value = optionalString(body[field], `file ${field}`);
      if (value !== undefined) version[field] = value;
    }
    let canModifyContent = optionalCapability(body.capabilities, "canModifyContent");
    if (canModifyContent !== undefined) version.canModifyContent = canModifyContent;
    return version;
  }

  /**
   * Keeps revision `revisionId` of file `fileId` in its version history for good, which Drive would
   * otherwise drop in time. Drive keeps at most 200 revisions of a file this way. It is sent once:
   * setting it again changes nothing, but a resend would skip the proof of the file that comes
   * before it, so a failure is left to the next approval, which proves the file again first. The
   * request has the write deadline: an approval holds the binding's decisions while it waits.
   */
  async keepRevision(fileId: string, revisionId: string): Promise<void> {
    requireDriveFileId(fileId);
    requireDriveFileId(revisionId);
    let params = new URLSearchParams({ fields: "id" });
    let response = await fetchWithAuthRetry(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}/revisions/${encodeURIComponent(revisionId)}?${params}`,
      {
        method: "PATCH",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ keepForever: true }),
      },
      this.getAccessToken, { retries: 1, timeoutMs: WRITE_TIMEOUT_MS });
    if (!response.ok) throw await driveError(response);
    await response.body?.cancel();
  }

  /** Whether the connected account may comment on a file, as Drive reports it. */
  async canComment(fileId: string): Promise<boolean> {
    return this.#hasCapability(fileId, "canComment");
  }

  /** Whether the connected account may change who a file is shared with, as Drive reports it. */
  async canShare(fileId: string): Promise<boolean> {
    return this.#hasCapability(fileId, "canShare");
  }

  /** One named capability of one file. Absent reads as no. */
  async #hasCapability(fileId: string, capability: "canComment" | "canShare"): Promise<boolean> {
    requireDriveFileId(fileId);
    let params = new URLSearchParams({
      fields: `capabilities(${capability})`, supportsAllDrives: "true",
    });
    let body = await this.#getUnknown(`/files/${encodeURIComponent(fileId)}`, params);
    if (!isRecord(body)) throw new Error("Invalid Google Drive file response");
    return optionalCapability(body.capabilities, capability) === true;
  }

  /**
   * The Google account the token is for: its Drive permission ID, which its own permission on any
   * file carries, and its address when Drive gives one. The ID is required, since every caller
   * tells the account by it; the address is only asked for, so an answer without one is not a
   * failure.
   */
  async getAccountIdentity(
    signal?: AbortSignal,
  ): Promise<{ permissionId: string; emailAddress?: string }> {
    // `about.get` takes no `supportsAllDrives`: the account is the same in every drive.
    let body = await this.#getUnknown(
      "/about", new URLSearchParams({ fields: "user(permissionId,emailAddress)" }), signal);
    let user = isRecord(body) ? body.user : undefined;
    if (!isRecord(user) || typeof user.permissionId !== "string" || !user.permissionId) {
      throw new Error("Invalid Google Drive account identity response");
    }
    let emailAddress = user.emailAddress;
    return {
      permissionId: user.permissionId,
      ...(typeof emailAddress === "string" && emailAddress ? { emailAddress } : {}),
    };
  }

  /**
   * One page of a file's permissions, one per grantee, each with a detail for every source of its
   * access. Permissions that belong to a view of the file are left out.
   */
  async listPermissions(fileId: string, options: { pageToken?: string } = {})
      : Promise<DrivePermissionList> {
    requireDriveFileId(fileId);
    let params = new URLSearchParams({
      pageSize: "100", fields: `nextPageToken,permissions(${PERMISSION_FIELDS})`,
      supportsAllDrives: "true",
    });
    if (options.pageToken) params.set("pageToken", options.pageToken);
    let page = parseListPage(
      await this.#getUnknown(`/files/${encodeURIComponent(fileId)}/permissions`, params),
      "permissions", parsePermission);
    return {
      permissions: page.permissions.filter(permission => permission !== undefined),
      ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}),
    };
  }

  /**
   * Gives `grant` on a file and returns the permission Drive holds for the grantee afterwards,
   * which is an existing one when the grantee already had access. `notify` says whether Google
   * emails a user or a group, with `message` in the email. A domain and anyone are never emailed:
   * asking for that is refused before any request is made.
   *
   * Ownership is never transferred, no expiry is set, and no role above `writer` is given.
   * Never replayed on a 429, a 5xx or a timeout (see {@link driveWriteFailure}).
   */
  async createPermission(
    fileId: string, grant: DrivePermissionGrant, options: { notify: boolean; message?: string },
  ): Promise<DrivePermissionRecord> {
    requireDriveFileId(fileId);
    requireGivableRole(grant.role);
    let body: Record<string, unknown> = { type: grant.type, role: grant.role };
    if (grant.type === "user" || grant.type === "group") {
      body.emailAddress = grant.emailAddress;
    } else {
      if (options.notify || options.message !== undefined) {
        throw new Error("Only a user or a group can be emailed about access.");
      }
      if (grant.type === "domain") body.domain = grant.domain;
      // Always said, so that whether public or domain-wide access can be found by searching
      // never rests on Drive's default.
      body.allowFileDiscovery = grant.allowFileDiscovery === true;
    }
    let params = new URLSearchParams({
      sendNotificationEmail: String(options.notify), fields: PERMISSION_FIELDS,
      supportsAllDrives: "true",
    });
    if (options.message !== undefined) params.set("emailMessage", options.message);
    return parseWrittenPermission(await this.#writeJson(
      "POST", `/files/${encodeURIComponent(fileId)}/permissions`, params, body));
  }

  /**
   * Sets the role of one permission of a file and returns the permission as Drive holds it
   * afterwards. Never replayed on a 429, a 5xx or a timeout (see {@link driveWriteFailure}).
   */
  async updatePermission(
    fileId: string, permissionId: string, role: DriveGivableRole,
  ): Promise<DrivePermissionRecord> {
    requireDriveFileId(fileId);
    requireDrivePermissionId(permissionId);
    requireGivableRole(role);
    let params = new URLSearchParams({ fields: PERMISSION_FIELDS, supportsAllDrives: "true" });
    return parseWrittenPermission(await this.#writeJson(
      "PATCH",
      `/files/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(permissionId)}`,
      params, { role }));
  }

  /**
   * Removes one permission from a file. A 404 is thrown like any other failure: Drive answers it
   * for a permission that is gone and for a file the account cannot see alike, so it does not
   * prove the access is gone. Never replayed on a 429, a 5xx or a timeout.
   */
  async deletePermission(fileId: string, permissionId: string): Promise<void> {
    requireDriveFileId(fileId);
    requireDrivePermissionId(permissionId);
    await this.#writeJson(
      "DELETE",
      `/files/${encodeURIComponent(fileId)}/permissions/${encodeURIComponent(permissionId)}`,
      new URLSearchParams({ supportsAllDrives: "true" }));
  }

  /**
   * Moves a file or folder by swapping one parent for another, and returns the parents Drive
   * holds for it afterwards. Both are always sent: adding a parent alone moves the file out of
   * wherever it is, and removing one alone drops it in the root of My Drive.
   * Never replayed on a 429, a 5xx or a timeout (see {@link driveWriteFailure}).
   */
  async swapParent(
    fileId: string, move: { addParent: string; removeParent: string },
  ): Promise<{ id: string; parents: string[] }> {
    requireDriveFileId(fileId);
    requireDriveFileId(move.addParent);
    requireDriveFileId(move.removeParent);
    let params = new URLSearchParams({
      addParents: move.addParent, removeParents: move.removeParent, fields: "id,parents",
      supportsAllDrives: "true",
    });
    let body = await this.#writeJson("PATCH", `/files/${encodeURIComponent(fileId)}`, params, {});
    if (!isRecord(body) || body.id !== fileId) {
      throw new Error("Google Drive answered a move for a different file");
    }
    let parents = optionalParents(body.parents);
    if (!parents?.length) {
      throw new Error("Google Drive answered a move without the file's parents");
    }
    return { id: fileId, parents };
  }

  /**
   * Renames a file or folder and returns its name as Drive holds it afterwards. Drive renames
   * before it reads the response mask, and keeps an empty name's file as it was.
   * Never replayed on a 429, a 5xx or a timeout (see {@link driveWriteFailure}).
   */
  async renameFile(fileId: string, name: string): Promise<{ id: string; name: string }> {
    requireDriveFileId(fileId);
    let params = new URLSearchParams({ fields: "id,name", supportsAllDrives: "true" });
    let body = await this.#writeJson(
      "PATCH", `/files/${encodeURIComponent(fileId)}`, params, { name });
    if (!isRecord(body) || body.id !== fileId) {
      throw new Error("Google Drive answered a rename for a different file");
    }
    if (typeof body.name !== "string") {
      throw new Error("Google Drive answered a rename without the file's name");
    }
    return { id: fileId, name: body.name };
  }

  /**
   * One page of a file's comments, deleted ones left out. `startModifiedTime` (RFC 3339) keeps
   * only comments modified at or after it, a reply counting as a modification of its comment.
   */
  async listComments(
    fileId: string, options: { pageToken?: string; startModifiedTime?: string } = {},
  ): Promise<DriveCommentList> {
    requireDriveFileId(fileId);
    let params = new URLSearchParams({
      pageSize: "100", fields: `nextPageToken,comments(${COMMENT_FIELDS})`,
    });
    if (options.pageToken) params.set("pageToken", options.pageToken);
    if (options.startModifiedTime) params.set("startModifiedTime", options.startModifiedTime);
    return parseListPage(
      await this.#getUnknown(`/files/${encodeURIComponent(fileId)}/comments`, params),
      "comments", parseComment);
  }

  /** One comment and its replies. */
  async getComment(fileId: string, commentId: string): Promise<DriveCommentRecord> {
    requireDriveFileId(fileId);
    requireDriveCommentId(commentId);
    let params = new URLSearchParams({ fields: COMMENT_FIELDS });
    let comment = parseComment(await this.#getUnknown(
      `/files/${encodeURIComponent(fileId)}/comments/${encodeURIComponent(commentId)}`, params));
    if (comment.id !== commentId) throw new Error("Google Drive returned a different comment");
    return comment;
  }

  /** One page of a comment's replies, deleted ones left out. */
  async listReplies(fileId: string, commentId: string, options: { pageToken?: string } = {})
      : Promise<DriveReplyList> {
    requireDriveFileId(fileId);
    requireDriveCommentId(commentId);
    let params = new URLSearchParams({
      pageSize: "100", fields: `nextPageToken,replies(${REPLY_FIELDS})`,
    });
    if (options.pageToken) params.set("pageToken", options.pageToken);
    return parseListPage(
      await this.#getUnknown(
        `/files/${encodeURIComponent(fileId)}/comments/${encodeURIComponent(commentId)}/replies`,
        params),
      "replies", parseReply);
  }

  /**
   * Posts a plain comment on a file, with no anchor and no quoted file content: Docs lists a
   * comment made through the API under "Original content deleted", with or without them.
   *
   * Sent again only by the auth retry, after Google refused the token: any other error does not
   * prove nothing was posted (see {@link driveWriteFailure}).
   */
  async createComment(fileId: string, content: string): Promise<DriveCommentRecord> {
    requireDriveFileId(fileId);
    checkCommentContent(content);
    return parseComment(await this.#writeJson(
      "POST", `/files/${encodeURIComponent(fileId)}/comments`,
      new URLSearchParams({ fields: COMMENT_FIELDS }), { content }));
  }

  /**
   * Posts a reply to a comment, or resolves it with `action: "resolve"`, in which case `content`
   * may be left out and Drive stores `""`. A plain reply to a resolved comment reopens it.
   *
   * Sent again only by the auth retry, after Google refused the token: any other error does not
   * prove nothing was posted (see {@link driveWriteFailure}).
   */
  async createReply(
    fileId: string, commentId: string, reply: { content?: string; action?: "resolve" },
  ): Promise<DriveReplyRecord> {
    requireDriveFileId(fileId);
    requireDriveCommentId(commentId);
    // Only a resolve may go without content.
    if (reply.content !== undefined || reply.action !== "resolve") {
      checkCommentContent(reply.content ?? "", "reply");
    }
    return parseReply(await this.#writeJson(
      "POST",
      `/files/${encodeURIComponent(fileId)}/comments/${encodeURIComponent(commentId)}/replies`,
      new URLSearchParams({ fields: REPLY_FIELDS }),
      {
        ...(reply.content === undefined ? {} : { content: reply.content }),
        ...(reply.action === undefined ? {} : { action: reply.action }),
      }));
  }

  /**
   * Fresh access checks for typed disclosure units. Content needs leave to download it, which Drive
   * withholds from viewers when downloading is restricted; an omitted answer counts as no leave.
   */
  async checkObservations(observations: readonly DriveUnit[]): Promise<boolean[]> {
    return this.#batchGetFiles(
      observations.map(observation => observation.fileId),
      DRIVE_OBSERVATION_FIELDS,
      (part, _fileId, index) => {
        if (!batchPartAllowed(part)) return false;
        let observation = observations[index];
        if (observation.kind === "file") return true;
        let node = parseDriveScopeNode(part.body, observation.fileId);
        return observation.kind === "content" ? node.canDownload === true : isListableFolderNode(node);
      },
    );
  }

  /**
   * Fresh ancestry facts for a folder-scope proof, in the requested order.
   *
   * `undefined` marks a file-specific denial (403/404). API disabled, quota, an account-wide policy
   * block, malformed multipart, a bad Content-ID, and a body answering for another file all throw,
   * so none of them can be read as "not a descendant" and quietly narrow a listing. A 403 whose
   * reason Google does not document as account-wide still counts as a denial. `nameOf` is the one
   * file whose name is read too, in the same batch: a rename's target. Given up on when `signal`
   * aborts.
   */
  async getScopeNodes(
    fileIds: readonly string[], options: { nameOf?: string; signal?: AbortSignal } = {},
  ): Promise<(DriveScopeNode | undefined)[]> {
    let { nameOf, signal } = options;
    return this.#batchGetFiles(fileIds,
      fileId => fileId === nameOf ? `${DRIVE_SCOPE_NODE_FIELDS},name` : DRIVE_SCOPE_NODE_FIELDS,
      (part, fileId) =>
        batchPartAllowed(part) ? parseDriveScopeNode(part.body, fileId) : undefined, signal);
  }

  /**
   * Runs `files.get` batches of at most 100 IDs, mapping each placed part back to its ID, until
   * `signal` aborts. `fields` is every part's mask, or the mask of each file by its ID.
   */
  async #batchGetFiles<T>(
    fileIds: readonly string[],
    fields: string | ((fileId: string) => string),
    mapPart: (part: BatchAccessPart, fileId: string, index: number) => T,
    signal?: AbortSignal,
  ): Promise<T[]> {
    let result: T[] = [];
    for (let offset = 0; offset < fileIds.length; offset += MAX_BATCH_FILES) {
      let chunk = fileIds.slice(offset, offset + MAX_BATCH_FILES);
      let parts = await this.#batchGetChunk(chunk, fields, signal);
      result.push(...parts.map((part, index) => mapPart(part, chunk[index], offset + index)));
    }
    return result;
  }

  async #batchGetChunk(
    fileIds: readonly string[], fields: string | ((fileId: string) => string),
    signal: AbortSignal | undefined,
  ): Promise<BatchAccessPart[]> {
    let boundary = `gadgets_drive_${crypto.randomUUID()}`;
    let parts = fileIds.map((fileId, index) => [
      `--${boundary}`,
      "Content-Type: application/http",
      `Content-ID: <item-${index}>`,
      "",
      `GET /drive/v3/files/${encodeURIComponent(fileId)}?fields=${
        encodeURIComponent(typeof fields === "string" ? fields : fields(fileId))}` +
        "&supportsAllDrives=true HTTP/1.1",
      "Accept: application/json",
      "",
      "",
    ].join("\r\n"));
    let body = `${parts.join("")}--${boundary}--\r\n`;

    // Capture the token this batch actually sent so an inner 401 can invalidate the same cache
    // entry `fetchWithAuthRetry` would have refreshed, had the outer POST not been 200.
    let lastToken: string | undefined;
    let getToken: AccessTokenProvider = async opts => {
      lastToken = await this.getAccessToken(opts);
      return lastToken;
    };

    let replayed = false;
    let reloaded = false;
    for (;;) {
      let response = await fetchWithAuthRetry(DRIVE_BATCH_URL, {
        method: "POST",
        headers: {
          Accept: "multipart/mixed",
          "Content-Type": `multipart/mixed; boundary=${boundary}`,
        },
        body, ...(signal ? { signal } : {}),
      }, getToken, { idempotent: true });
      if (!response.ok) throw await driveError(response);

      let placed = await parseBatchAccessParts(response, fileIds.length);
      if (placed.some(part => part.status === 401)) {
        // The batch POST itself returns 200 when a subrequest 401s, so fetchWithAuthRetry's
        // one-shot refresh never sees it and a stale cached token would deny every file forever.
        // Force the same cache invalidation the helper uses, then replay the (read-only) batch once.
        if (replayed) {
          throw new Error("Google Drive batch subrequest failed: 401");
        }
        replayed = true;
        await this.getAccessToken({ forceRefresh: true, staleToken: lastToken });
        continue;
      }

      if (!reloaded && placed.some(batchPartLacksScope)) {
        // Likewise a subrequest refused for a missing scope: fetchWithAuthRetry's reload of the
        // token a reconnect stored never sees it, so a memoized token from before the reconnect
        // would deny every file until it expires. Replays only on a token that really changed.
        reloaded = true;
        if (await this.getAccessToken({ reloadStored: true }) !== lastToken) continue;
      }

      return placed;
    }
  }

  /**
   * One write request, with its own timeout on each attempt, whose answer is read through the
   * mask in `params`; a 204 answers `undefined`. It is never replayed on a 429, a 5xx or a
   * timeout. The auth retry sends it again after a 401 or a 403 only when the token provider
   * hands back another token than the one Google refused, so which writes can go out twice is
   * decided by the provider this client was built over.
   */
  async #writeJson(
    method: "POST" | "PATCH" | "DELETE", path: string, params: URLSearchParams,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    let response = await fetchWithAuthRetry(
      `${DRIVE_API_BASE}${path}?${params}`,
      {
        method,
        headers: {
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      this.getAccessToken, { timeoutMs: WRITE_TIMEOUT_MS });
    if (!response.ok) throw await driveError(response);
    if (response.status === 204) return undefined;
    let text = await readBoundedText(
      response, MAX_JSON_RESPONSE_BYTES, "Google Drive response was too large");
    return parseDriveJson(text, "response");
  }

  async #getUnknown(path: string, params: URLSearchParams, signal?: AbortSignal): Promise<unknown> {
    let response = await fetchWithAuthRetry(
      `${DRIVE_API_BASE}${path}?${params}`,
      { headers: { Accept: "application/json" }, ...(signal ? { signal } : {}) },
      this.getAccessToken);
    if (!response.ok) throw await driveError(response);
    let text = await readBoundedText(
      response, MAX_JSON_RESPONSE_BYTES, "Google Drive response was too large");
    return parseDriveJson(text, "response");
  }
}
