import type { ActionFileReference } from "@gadgets/gatekeeper-kit/action-files";
import type { ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import { CursorPager, type Pager } from "./cursor";
import {
  FOLDER_MIME_TYPE, MAX_QUERY_PARENTS, MY_DRIVE_ROOT, SHORTCUT_MIME_TYPE,
  isFileInvisible, isInsufficientScope, isListableFolderFile, isListableFolderNode,
  type DriveApi, type DriveCommentList, type DriveCorpus, type DriveFile, type DriveFileList,
  type DriveListFilesOptions, type DriveScopeNode,
} from "./drive-api";
import {
  isDirectChild, isShortcutChild, outsideScope, readFolderLocation,
  type FolderLocation,
} from "./drive-folder-scope";
import type { DriveObservation } from "./drive-observers";
import { fileSubresourceIds, type FileSubresource } from "./file-subresources";
import type {
  DriveBindingAccess, DriveComment, DriveEntry, DriveExportFormat, DriveFolderListOptions,
  DriveFolderSearchQuery, DriveListOptions, DriveOrder, DriveScope, DriveSearchQuery,
} from "./drive-types";

/** Exact MIME type for native Google Docs files. */
export const GOOGLE_DOC_MIME_TYPE = "application/vnd.google-apps.document";
/** Exact MIME type for native Google Sheets files. */
export const GOOGLE_SHEET_MIME_TYPE = "application/vnd.google-apps.spreadsheet";
/** Exact MIME type for native Google Slides files. */
export const GOOGLE_SLIDES_MIME_TYPE = "application/vnd.google-apps.presentation";
/** Exact MIME type Drive gives a PDF. */
export const PDF_MIME_TYPE = "application/pdf";

const FOLDER_MOVED = "The connected Drive folder moved to another drive; open a new listing.";

const SHARED_DRIVE_ROOT =
  "A shared drive's own sharing is its membership, which is neither listed nor changed here. " +
  "Its members are listed as inherited access on any file or folder in the drive.";
const MY_DRIVE_ROOT_SHARING =
  "The top level of My Drive itself is neither listed nor shared here. Share a file or a folder " +
  "in it instead.";
const SHARED_DRIVE_ROOT_RENAME =
  "A shared drive's top level is the drive itself, which is renamed in Google Drive, not here.";
const MY_DRIVE_ROOT_RENAME = "The top level of My Drive cannot be renamed.";

/** The refusal of a move on a single-file binding, which has no second folder to move into. */
export const MOVE_SINGLE_FILE =
  "A single-file Drive binding cannot move its file. Moving takes a folder binding that holds " +
  "both the folder the file is in and the folder it goes to, or an all-of-Drive binding, with " +
  "read and write access.";
/** The refusal of a move whose destination is the file itself. */
export const MOVE_INTO_ITSELF = "A folder cannot be moved into itself.";
const MOVE_ALREADY_THERE = "That file is already in that folder.";
const MOVE_TRASHED = "That file is in the trash, so it cannot be moved.";
const MOVE_NOT_ONE_FOLDER =
  "That file is not in exactly one folder the connected account can see, so it cannot be moved " +
  "here.";
const MOVE_OTHER_DRIVE =
  "Moving between drives is not supported: the file and the folder must be in the same shared " +
  "drive, or both outside shared drives.";
const MOVE_NOT_A_FOLDER = "The destination is not a folder.";
const MOVE_INTO_TRASH = "That folder is in the trash, so nothing can be moved into it.";
const MOVE_FOLDER_DESTINATION =
  "That is not a folder this binding can move into: the destination is a direct child folder of " +
  "the positioned folder, or getScope().parentFolderId. A folder further away inside the " +
  "connected folder is reached one level per move, each from the session of the folder the file " +
  "is then in; one outside it takes a binding to a folder that holds both ends, or to all of " +
  "Drive.";
const MOVE_CANNOT_ADD = "The connected account cannot add files to that folder.";

function cannotMoveFile(fileId: string): string {
  return `The connected account cannot move Drive file ${fileId}.`;
}

const MOVE_TITLE = "Check Google Drive move";

/** What a move's scope proof says it checks, with both IDs as Drive answered them. */
function moveDescription(fileId: string, folderId: string): string {
  return `Check that Drive file ${fileId} can be moved into folder ${folderId}.`;
}

/** The refusal of a destination a folder binding cannot move into. */
function refuseFolderDestination(): never {
  throw new Error(MOVE_FOLDER_DESTINATION);
}

/** The refusal of a copy on a single-file binding, which has no folder to copy into. */
export const COPY_SINGLE_FILE =
  "A single-file Drive binding cannot copy its file. Copying takes a folder binding or an " +
  "all-of-Drive binding, with read and write access.";
const COPY_TRASHED = "That file is in the trash, so it cannot be copied.";
const COPY_FOLDER = "A folder cannot be copied. Copy the files in it one at a time.";
const COPY_SHORTCUT =
  "A shortcut cannot be copied. Copy the file it points to, where this binding reaches it.";
const COPY_NEEDS_FOLDER =
  "That file is not in exactly one folder the connected account can see, so name the folder " +
  "the copy goes into with folderId.";
const COPY_INTO_TRASH = "That folder is in the trash, so nothing can be copied into it.";
const COPY_FOLDER_DESTINATION =
  "That is not a folder this binding can copy into: the destination is the positioned folder, a " +
  "direct child folder of it, or getScope().parentFolderId. A folder further away inside the " +
  "connected folder is reached from a session opened at it or next to it; one outside it takes a " +
  "binding to a folder that holds both, or to all of Drive.";

function cannotCopyFile(fileId: string): string {
  return `The connected account cannot copy Drive file ${fileId}.`;
}

const COPY_TITLE = "Check Google Drive copy";

/** What a copy's scope proof says it checks: the file, and the folder once it is known. */
function copyDescription(fileId: string, folderId?: string): string {
  return folderId === undefined
    ? `Check that Drive file ${fileId} can be copied.`
    : `Check that Drive file ${fileId} can be copied into folder ${folderId}.`;
}

/** The refusal of a destination a folder binding cannot copy into. */
function refuseCopyDestination(): never {
  throw new Error(COPY_FOLDER_DESTINATION);
}

/** The refusal of an upload on a single-file binding, which has no folder to upload into. */
export const UPLOAD_SINGLE_FILE =
  "A single-file Drive binding cannot upload files. Uploading takes a folder binding or an " +
  "all-of-Drive binding, with read and write access.";
const UPLOAD_NEEDS_FOLDER =
  "Name the folder the file goes into with folderId, or root for the top level of My Drive.";
const UPLOAD_INTO_TRASH = "That folder is in the trash, so nothing can be uploaded into it.";
const UPLOAD_FOLDER_DESTINATION =
  "That is not a folder this binding can upload into: the destination is the positioned folder, " +
  "a direct child folder of it, or getScope().parentFolderId. A folder further away inside the " +
  "connected folder is reached from a session opened at it or next to it; one outside it takes a " +
  "binding to a folder that holds it, or to all of Drive.";

const UPLOAD_TITLE = "Check Google Drive upload";

/** What an upload's scope proof says it checks. */
function uploadDescription(folderId: string): string {
  return `Check that a file can be uploaded into folder ${folderId}.`;
}

/** The refusal of a destination a folder binding cannot upload into. */
function refuseUploadDestination(): never {
  throw new Error(UPLOAD_FOLDER_DESTINATION);
}

// Agent-supplied query values go in the approval description, so each value and the whole string
// are capped. They are not logged and they stay out of the title.
const MAX_OBSERVATION_VALUE = 32;
const MAX_OBSERVATION_DESCRIPTION = 240;

/** Immutable authority carried by one Drive gatekeeper binding. */
export type DriveBindingScope =
  | { kind: "account" }
  | { kind: "folder"; folderId: string }
  | { kind: "file"; fileId: string };

/**
 * Refuses a binding whose persisted scope predates this model rather than widening it: an
 * unrecognized kind would fall through every narrow check and be served as account scope.
 */
export function requireDriveBindingScope(scope: DriveBindingScope): DriveBindingScope {
  switch (scope.kind) {
    case "account":
    case "folder":
    case "file":
      return scope;
  }
  throw new Error(
    "This Google Drive connection predates the current folder resource. Remove it and connect " +
    "the folder or shared drive again.");
}

type DriveSessionScope = Exclude<DriveBindingScope, { kind: "folder" }>;
type DriveSessionApi = Pick<
  DriveApi,
  "listFiles" | "getFile" | "getScopeNodes" | "findShortcut" | "canComment" | "canShare" |
  "listComments" | "findNamed"
>;
/** A page's proven scope: the bound drive, and the parents its files must sit directly under. */
type FolderPageScope = {driveId: string | undefined; parents: DriveScopeNode[]};

/**
 * An observation description before the read reports what it depends on: the {@link NativeRead}
 * adds the subresources, and any observer exclusions, itself.
 */
export type NativeObservation = Omit<ObservationDescription, "excludeObservers" | "subresources">;

/**
 * Authorizes one disclosure. `subresources` is required because nothing else records what a Drive,
 * Docs, Sheets or Slides read depends on: an observation without it would leave later observers
 * unchecked against what it read.
 */
export type SubresourceAuthorizer =
  (description: ObservationDescription & {subresources: string[]}) => Promise<void>;

/**
 * Performs one Docs, Sheets, Slides, PDF or file content read and authorizes it before the value
 * is disclosed, reporting the file it read (see file-subresources.ts) and whatever its scope
 * check proved.
 *
 * The fetch is a thunk rather than a value so a scope check can refuse before the provider is
 * contacted at all.
 */
export type NativeRead = <T>(
  fetch: () => Promise<T>,
  observe: (value: T) => NativeObservation,
) => Promise<T>;

/** How a session core's `nativeRead` treats one read. */
export type NativeReadOptions = {
  /**
   * Discloses the file's content -- its bytes or a PDF's text -- rather than what a viewer sees, so
   * the read reports the file's content, which an observer passes only with leave to download.
   */
  content?: boolean;
  /**
   * Folder bindings only: sees the file's metadata from each re-proof, before and after the fetch,
   * and throws to refuse a read of a file that has changed since it was opened.
   */
  unchanged?: (file: DriveFile) => void;
  /**
   * Awaited once every check of the read has passed and before it is reported, and throws to
   * refuse it: the last moment its caller can give the read up unreported.
   */
  beforeReport?: () => Promise<void>;
};

/**
 * Reads and authorizes with no live scope check, for a binding whose scope cannot move. Every read
 * reports `subresources`: the file it reads, or none for one not created yet.
 */
export function unguardedNativeRead(
  authorize: SubresourceAuthorizer,
  subresources: readonly FileSubresource[],
): NativeRead {
  let ids = fileSubresourceIds(subresources);
  return async <T>(fetch: () => Promise<T>, observe: (value: T) => NativeObservation) => {
    let value = await fetch();
    await authorize({...observe(value), subresources: ids});
    return value;
  };
}

/**
 * What a read of Drive file `fileId` reads: the file's content when Drive downloads it, and
 * otherwise the Doc, Sheet or Slides presentation its own API names.
 */
function nativeSubresource(fileId: string, mimeType: string, content = false): FileSubresource {
  if (content) return {kind: "content", fileId};
  switch (mimeType) {
    case GOOGLE_DOC_MIME_TYPE: return {kind: "document", fileId};
    case GOOGLE_SHEET_MIME_TYPE: return {kind: "spreadsheet", fileId};
    case GOOGLE_SLIDES_MIME_TYPE: return {kind: "presentation", fileId};
  }
  throw new Error(`Google Drive has no native read of ${mimeType} files.`);
}

/**
 * Everything one Drive session core enforces and reports through.
 *
 * `authorize` is part of the construction because it is the one thing that differs between the
 * cores a session builds: they share its scope, but a capability handed to the caller -- a cursor,
 * a native child -- authorizes through an approval queue with its own lifetime.
 */
export type DriveSessionCoreOptions = {
  api: DriveSessionApi;
  scope: DriveSessionScope;
  /** The binding's access, which `getScope()` reports with its scope. */
  access: DriveBindingAccess;
  authorize: SubresourceAuthorizer;
};

/** Construction contract for one positioned folder capability core. */
export type DriveFolderSessionCoreOptions = Omit<DriveSessionCoreOptions, "scope"> & {
  location: FolderLocation;
  /**
   * Called, and awaited, before a file is refused because it is neither a live direct child
   * of the folder the session stands on nor, where followed, a shortcut's target among those
   * children, at an open or at a read: with the file's id, the file as Drive just answered it
   * (`undefined` for one the connected account cannot see) and the session's saved path as it
   * was just proved. NOT called where the session's own saved path fails its proof, which says
   * nothing of the file. It changes nothing of the refusal: what it throws is not caught here,
   * so it must not throw.
   */
  refused?: (
    fileId: string, file: DriveScopeNode | undefined, path: readonly DriveScopeNode[],
  ) => Promise<void>;
};

/** Either core a Drive session can be driving. */
export type DriveCore = DriveSessionCore | DriveFolderSessionCore;

/** An in-scope file or folder a write is about to be queued on, as its scope check found it. */
export type DriveWriteTarget = {
  fileId: string;
  /** The target's current name, which a write's approval shows beside its ID. */
  name: string;
  mimeType?: string;
  /** Whether it is a folder, so that sharing it shares what it holds. */
  isFolder: boolean;
  /**
   * Folder binding: the path from the bound root to the target's parent, or, with `self`, to it.
   */
  folderIds?: string[];
  /** Folder binding: the target is the positioned folder itself. */
  self?: true;
  /** The target is in the trash, which only an account or file binding reaches. */
  trashed?: true;
};

/**
 * What a write target is proved for: the observation's wording, whether the positioned folder
 * itself counts, and, for a purpose a drive's own top level is refused for, what each is refused
 * with.
 */
type TargetPurpose = {
  title: string;
  noun: "comments" | "sharing" | "name";
  allowSelf: boolean;
  roots?: { myDrive: string; sharedDrive: string };
  /** The account must be able to rename the target, which is checked before it is reported. */
  renames?: true;
};

const COMMENT_TARGET: TargetPurpose =
  { title: "Open Google Drive comments", noun: "comments", allowSelf: false };
const SHARING_TARGET: TargetPurpose = {
  title: "Open Google Drive sharing", noun: "sharing", allowSelf: true,
  roots: { myDrive: MY_DRIVE_ROOT_SHARING, sharedDrive: SHARED_DRIVE_ROOT },
};
// Drive renames a shared drive through drives.update, and refuses to rename the My Drive root.
const RENAME_TARGET: TargetPurpose = {
  title: "Rename a Google Drive file", noun: "name", allowSelf: true,
  roots: { myDrive: MY_DRIVE_ROOT_RENAME, sharedDrive: SHARED_DRIVE_ROOT_RENAME },
  renames: true,
};

/** A file as a write's scope check found it, with the folder binding's `path` to it. */
function writeTarget(
  file: DriveFile, path?: Pick<DriveWriteTarget, "folderIds" | "self">,
): DriveWriteTarget {
  return {
    fileId: file.id,
    name: file.name,
    ...(file.mimeType ? { mimeType: file.mimeType } : {}),
    isFolder: file.mimeType === FOLDER_MIME_TYPE,
    // Checked again at apply, where a file Drive does not say is live counts as trashed.
    ...(file.trashed ? { trashed: true } : {}),
    ...path,
  };
}

/** A move as its scope check found it: the file, the folder it is in, and the folder it goes to. */
export type DriveMoveTarget = {
  fileId: string;
  /** The file's current name. */
  name: string;
  /** Whether it is a folder, so that everything in it moves with it. */
  isFolder: boolean;
  /** The folder the file is in. */
  fromFolderId: string;
  /** The folder the file goes to, by its own ID however the caller named it. */
  toFolderId: string;
  /** The destination's name. Absent for the connected account's own My Drive root. */
  toName?: string;
  /** Folder binding: the positioned folder's name, which that session's reads already report. */
  fromName?: string;
  /** The source is the connected account's own My Drive root, which no observation reports. */
  fromMyDrive?: true;
  /** The destination is the connected account's own My Drive root, which no observation reports. */
  toMyDrive?: true;
  /** Folder binding: the path from the bound root to the positioned folder, which is the source. */
  folderIds?: string[];
};

/** A copy as its scope check found it: the file, and the folder the copy goes into. */
export type DriveCopyTarget = {
  fileId: string;
  /** The file's current name. */
  name: string;
  mimeType: string;
  /** The file's size in bytes, when Drive gives one. */
  size?: number;
  /** The folder the copy goes into, by its own ID however the caller named it. */
  toFolderId: string;
  /** The destination's name. Absent for the connected account's own My Drive root. */
  toName?: string;
  /** The destination is the connected account's own My Drive root, which no observation reports. */
  toMyDrive?: true;
  /** The shared drive the destination is in. */
  driveId?: string;
  /** Folder binding: the path from the bound root to the positioned folder, which holds the file. */
  folderIds?: string[];
  /** The connected account may download the file, which an exported copy needs. */
  canDownload?: true;
};

/** The folder a copy or an upload goes into, as its scope check found it. */
export type DriveUploadDestination = Pick<
  DriveCopyTarget, "toFolderId" | "toName" | "toMyDrive" | "driveId" | "folderIds">;

/** An upload's destination, with the live files already named as the upload is in it. */
export type DriveUploadInto = DriveUploadDestination & { named: DriveFile[] };

/**
 * What a simulated entry holds, which decides what showing it reports and what reading it gives: a
 * copy's content is the file it is a copy of, as that file is now; an exported copy's is Google's
 * export of a file into `format`; an upload's is the bytes the workspace gave, kept until it is
 * decided. On a folder binding, a copy's and an export's `folderIds` are the saved path from the
 * bound root to the folder the source was a child of when it was queued, by which showing the
 * entry proves the source is still there.
 */
export type SimulatedContent =
  | { kind: "copy"; sourceId: string; folderIds?: readonly string[] }
  | { kind: "export"; sourceId: string; format: DriveExportFormat; folderIds?: readonly string[] }
  | { kind: "upload"; file: ActionFileReference };

/**
 * An entry a read shows that is not on Drive yet: a copy, an exported copy or an upload waiting for
 * approval, in the folder `entry.parentId` names.
 */
export type SimulatedEntry = {
  entry: DriveEntry;
  /** The action that queued it, whose attempt marker says whether a send may have made it. */
  actionId: number;
  content: SimulatedContent;
};

/**
 * The file a simulated entry's content comes from: a copy's or an export's source. An upload's
 * name and bytes are the workspace's own, so it has none.
 */
function sourceUnits({content}: SimulatedEntry): DriveObservation[] {
  return content.kind === "upload" ? [] : [{kind: "file", fileId: content.sourceId}];
}

/**
 * What showing a simulated entry reports on an account binding: its source, and the folder it goes
 * into. It has no sharing of its own, so who could see it is who can list that folder, as a
 * listing of it reports, the account's own My Drive root included.
 */
function simulatedUnits(simulated: SimulatedEntry): DriveObservation[] {
  let {parentId} = simulated.entry;
  if (parentId === undefined) outsideScope();
  return [...sourceUnits(simulated), {kind: "folder", fileId: parentId}];
}

/** What a simulated entry is, as an observation describes it. */
function simulatedAbout({entry, content}: SimulatedEntry): string {
  return content.kind === "copy" ? `a copy of Drive file ${content.sourceId}`
    : content.kind === "export" ? `an export of Drive file ${content.sourceId}`
    : `an upload into folder ${entry.parentId}`;
}

/**
 * What showing a copy of file `sourceId` into folder `folderId` reports on an account binding: the
 * file, and that folder. A copy has no sharing of its own, so who could see it is who can list
 * that folder, as a listing of it reports, the account's own My Drive root included.
 */
function copyUnits(sourceId: string, folderId: string): DriveObservation[] {
  return [{kind: "file", fileId: sourceId}, {kind: "folder", fileId: folderId}];
}

/** A page of a listing, with the simulated entries it shows. */
type ShownPage = { page: DriveFileList; shown: SimulatedEntry[] };

/**
 * A page of a listing, fetched with `fetch`, and the simulated entries it shows. It may fetch the
 * page again, when an approval may have changed both while it was fetched.
 */
type SimulatedPage = (fetch: () => Promise<DriveFileList>) => Promise<ShownPage>;

/**
 * A {@link SimulatedPage} of a listing of folder `folderId`, which shows entries on its last page.
 * `prove` keeps those of the entries it is given that the session may show, as Drive reads them
 * now; a listing that proves nothing passes none.
 */
export type SimulatedListing = (
  folderId: string, fetch: () => Promise<DriveFileList>,
  prove?: (shown: SimulatedEntry[]) => Promise<SimulatedEntry[]>,
) => Promise<ShownPage>;

/** One page of a file's comments, as the caller sees it. */
export type CommentPage = {
  comments: DriveComment[];
  nextPageToken?: string;
  /**
   * Whether the page shows what this binding read from the file as a Google Doc: a comment
   * awaiting approval that quotes it. Such a page reports the document as well.
   */
  quotesDocument?: boolean;
};

/**
 * Fetches one page of a file's comments with `fetch` and maps it to what the caller sees, with
 * whatever this binding has queued for the file.
 */
export type CommentPageReader = (fetch: () => Promise<DriveCommentList>) => Promise<CommentPage>;

function requiredString(value: string | undefined, field: string): string {
  if (!value) throw new Error(`Google Drive omitted required file ${field}`);
  return value;
}

/** Drive's `modifiedTime`, validated. */
export function driveModifiedTime(file: DriveFile): Date {
  let modifiedTime = new Date(requiredString(file.modifiedTime, "modifiedTime"));
  if (Number.isNaN(modifiedTime.valueOf())) {
    throw new Error("Google Drive returned an invalid modifiedTime");
  }
  return modifiedTime;
}

/** Maps one validated provider file to the permanent agent-facing declaration. */
export function driveFileToEntry(file: DriveFile): DriveEntry {
  let mimeType = requiredString(file.mimeType, "mimeType");
  let isFolder = mimeType === FOLDER_MIME_TYPE;
  let isShortcut = mimeType === SHORTCUT_MIME_TYPE;
  let modifiedTime = driveModifiedTime(file);

  let size: number | undefined;
  if (file.size !== undefined && !isFolder && !isShortcut) {
    size = Number(file.size);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error("Google Drive returned an invalid file size");
    }
  }
  let owner = file.driveId ? undefined : file.owners?.[0];
  let shortcut: DriveEntry["shortcut"];
  if (isShortcut && file.shortcutDetails) {
    shortcut = {
      targetId: requiredString(file.shortcutDetails.targetId, "shortcut targetId"),
      ...(file.shortcutDetails.targetMimeType ?
        { targetMimeType: file.shortcutDetails.targetMimeType } : {}),
    };
  }
  return {
    id: file.id,
    name: file.name,
    mimeType,
    isFolder,
    modifiedTime,
    ...(size === undefined ? {} : { size }),
    ...(owner ? {
      owner: {
        ...(owner.displayName ? { displayName: owner.displayName } : {}),
        ...(owner.emailAddress ? { emailAddress: owner.emailAddress } : {}),
      },
    } : {}),
    ...(file.parents?.[0] ? { parentId: file.parents[0] } : {}),
    ...(file.driveId ? { driveId: file.driveId } : {}),
    ...(file.webViewLink ? { webViewLink: file.webViewLink } : {}),
    ...(shortcut ? { shortcut } : {}),
  };
}

const ORDER_BY: Record<DriveOrder, string> = {
  modifiedTimeDesc: "modifiedTime desc",
  modifiedTimeAsc: "modifiedTime",
  nameAsc: "name",
  nameDesc: "name desc",
};

function orderBy(order: DriveOrder | undefined): string {
  if (order === undefined) return ORDER_BY.modifiedTimeDesc;
  let result = ORDER_BY[order];
  if (!result) throw new Error(`Unsupported Drive order: ${order}`);
  return result;
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function timestamp(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (!RFC3339.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new Error(`${field} must be an RFC 3339 timestamp`);
  }
  return value;
}

/**
 * A supplied parent is a narrowing the caller asked for, so a blank one is refused.
 *
 * Dropping it as if it were absent widens the read to the whole binding, which is the opposite of
 * what was asked; a blank name or text filter only matches more within the same scope.
 */
function narrowingParentId(directParentId?: string): string | undefined {
  if (directParentId === undefined) return undefined;
  let trimmed = directParentId.trim();
  if (!trimmed) {
    throw new Error("directParentId must not be blank; omit it to read the whole binding.");
  }
  return trimmed;
}

/**
 * Like {@link narrowingParentId}: a set naming nothing would widen the search, so it is refused.
 *
 * Checked here as well as in the query builder so a caller learns synchronously rather than from
 * the first page of a cursor it already holds.
 */
function narrowingChildFolderIds(ids?: readonly string[]): string[] | undefined {
  if (ids === undefined) return undefined;
  let trimmed = [...new Set(ids.map(id => id.trim()).filter(Boolean))];
  if (!trimmed.length) {
    throw new Error("childFolderIds must name at least one folder; omit it to search this folder.");
  }
  if (trimmed.length > MAX_QUERY_PARENTS) {
    throw new Error(
      `childFolderIds accepts at most ${MAX_QUERY_PARENTS} folders; search them in batches.`);
  }
  return trimmed;
}

function normalizeSearch(query: DriveSearchQuery): DriveSearchQuery {
  let namePrefix = query.namePrefix?.trim();
  let fullTextContains = query.fullTextContains?.trim();
  let directParentId = narrowingParentId(query.directParentId);
  let mimeTypes = query.mimeTypes?.map(value => value.trim()).filter(Boolean);
  let modifiedAfter = query.modifiedAfter
    ? timestamp(query.modifiedAfter, "modifiedAfter")
    : undefined;
  let modifiedBefore = query.modifiedBefore
    ? timestamp(query.modifiedBefore, "modifiedBefore")
    : undefined;
  let normalized: DriveSearchQuery = {};
  if (namePrefix) normalized.namePrefix = namePrefix;
  if (fullTextContains) normalized.fullTextContains = fullTextContains;
  if (mimeTypes?.length) normalized.mimeTypes = mimeTypes;
  if (modifiedAfter) normalized.modifiedAfter = modifiedAfter;
  if (modifiedBefore) normalized.modifiedBefore = modifiedBefore;
  if (directParentId) normalized.directParentId = directParentId;
  if (query.order) normalized.order = query.order;

  if (Object.keys(normalized).every(key => key === "order")) {
    throw new Error("Drive search requires at least one filter");
  }
  if (normalized.fullTextContains && normalized.order) {
    throw new Error("Drive full-text search cannot specify an order");
  }
  if (normalized.modifiedAfter && normalized.modifiedBefore &&
      Date.parse(normalized.modifiedAfter) >= Date.parse(normalized.modifiedBefore)) {
    throw new Error("modifiedAfter must be earlier than modifiedBefore");
  }
  return normalized;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}...`;
}

function scopePhrase(scope: DriveBindingScope): string {
  switch (scope.kind) {
    case "account": return "the connected Drive account";
    case "folder": return `folder ${scope.folderId}`;
    case "file": return `file ${scope.fileId}`;
  }
}

function queryClauses(query: DriveListFilesOptions): string[] {
  let parts: string[] = [];
  if (query.namePrefix) {
    parts.push(`name starts with "${clip(query.namePrefix, MAX_OBSERVATION_VALUE)}"`);
  }
  if (query.fullTextContains) {
    parts.push(`full text contains "${clip(query.fullTextContains, MAX_OBSERVATION_VALUE)}"`);
  }
  if (query.mimeTypes?.length) {
    parts.push(`mime types ${query.mimeTypes.map(value => clip(value, MAX_OBSERVATION_VALUE)).join(", ")}`);
  }
  if (query.modifiedAfter) parts.push(`modified after ${query.modifiedAfter}`);
  if (query.modifiedBefore) parts.push(`modified before ${query.modifiedBefore}`);
  if (query.directParentIds?.length) {
    let noun = query.directParentIds.length === 1 ? "parent" : "parents";
    parts.push(
      `${noun} ${query.directParentIds.map(id => clip(id, MAX_OBSERVATION_VALUE)).join(", ")}`);
  }
  return parts;
}

function listingDescription(
  scope: DriveBindingScope,
  query: DriveListFilesOptions,
  count: number,
): string {
  let noun = count === 1 ? "entry" : "entries";
  let clauses = queryClauses(query);
  let text = `Read metadata for ${count} Drive ${noun} in ${scopePhrase(scope)}`;
  if (clauses.length) text += `; ${clauses.join("; ")}`;
  return clip(`${text}.`, MAX_OBSERVATION_DESCRIPTION);
}

/**
 * The disclosure protocol both cores run: reporting the Drive units each read depends on, and the
 * per-page authorization rule.
 *
 * Shared rather than copied because what a page reports is security-relevant, and two copies of a
 * security rule drift without saying so.
 */
abstract class DriveCoreBase {
  /**
   * The saved path a folder binding proves a write along at approval. An account or file binding
   * has none.
   */
  abstract readonly pathFolderIds: readonly string[] | undefined;
  protected readonly api: DriveSessionApi;
  protected readonly access: DriveBindingAccess;
  protected readonly authorize: SubresourceAuthorizer;

  constructor(options: Omit<DriveSessionCoreOptions, "scope">) {
    this.api = options.api;
    this.access = options.access;
    this.authorize = options.authorize;
  }

  /** Authorize one disclosure, reporting every unit in `observations` as a subresource. */
  protected authorizeUnits(
    observations: DriveObservation[], title: string, description: string,
  ): Promise<void> {
    return this.authorize({title, description, subresources: fileSubresourceIds(observations)});
  }

  /** {@link authorizeUnits} for plain file IDs. */
  protected authorizeFiles(
    fileIds: readonly string[], title: string, description: string,
  ): Promise<void> {
    return this.authorizeUnits(
      fileIds.map(fileId => ({kind: "file", fileId})), title, description);
  }

  /**
   * Authorize a read whose answer is relative to the connected account rather than to any file,
   * such as that it cannot list a folder or see a file. Nothing restricts who may see that, so it
   * reports no subresources.
   */
  protected authorizeAccountRelative(title: string, description: string): Promise<void> {
    return this.authorize({title, description, subresources: []});
  }

  /** Validate one file against this scope and authorize opening it as a `description`. */
  abstract openFile(fileId: string, description: string): Promise<DriveFile>;

  /**
   * Shows a simulated entry, reporting what {@link authorizeSimulated} reports, or refuses one this
   * session cannot show with `refuse`. The entry comes from what this binding queued; its source is
   * reported in its current state, as any read of it is.
   */
  async simulatedEntry(
    simulated: SimulatedEntry, refuse: () => never = outsideScope,
    beforeReport?: () => Promise<void>,
  ): Promise<DriveEntry> {
    await this.authorizeSimulated(simulated, "Read Google Drive metadata",
      `Read metadata for ${simulated.entry.id}, ${simulatedAbout(simulated)} waiting for approval.`,
      refuse, beforeReport);
    return simulated.entry;
  }

  /**
   * Reports a read of a simulated entry, as each scope reports one, refusing with `refuse`, before
   * anything is reported, one this session cannot show. `beforeReport` is awaited once every check
   * has passed, before the read is reported, and throws to refuse it.
   */
  abstract authorizeSimulated(
    simulated: SimulatedEntry, title: string, description: string, refuse?: () => never,
    beforeReport?: () => Promise<void>,
  ): Promise<void>;

  /** {@link openFile} for a native file of one type, before a nested content session is created. */
  async openNative(
    fileId: string,
    expectedMimeType: string,
    description: string,
  ): Promise<DriveFile> {
    let file = await this.openFile(fileId, description);
    if (file.mimeType !== expectedMimeType) {
      throw new Error(`The requested Drive file is not a ${description}.`);
    }
    return file;
  }

  /** {@link openNative}, answering only the file's ID. */
  async openNativeFile(
    fileId: string,
    expectedMimeType: string,
    description: string,
  ): Promise<string> {
    return (await this.openNative(fileId, expectedMimeType, description)).id;
  }

  /**
   * Refuses a file the connected account can only view. Google shows a file's comments only to
   * accounts that can comment on it, and answers the listing of an account that can only view the
   * file with none, which would read as a file without comments. The check is about the connected
   * account alone, so a file it can comment on observes nothing, and a refusal is reported with no
   * subresource. A failure of the check itself leaves as it came, with nothing reported.
   */
  async requireCommentable(fileId: string): Promise<void> {
    if (await this.api.canComment(fileId)) return;
    await this.authorizeAccountRelative("Check Google Drive file access",
      `Check whether the connected account can comment on Drive file ${fileId}.`);
    throw new Error(`The connected account can only view Drive file ${fileId}. Google shows a ` +
      "file's comments only to accounts that can comment on it, so this file's comments cannot " +
      "be read or added to here.");
  }

  /**
   * Refuses a file the connected account cannot share. Google refuses a file's permission list,
   * and a change to it, to an account that cannot share the file. The check is about the connected
   * account alone, so a file it can share observes nothing, and a refusal is reported with no
   * subresource. A file the account can no longer see is refused the same way; any other failure
   * of the check leaves as it came, with nothing reported.
   */
  async requireShareable(fileId: string): Promise<void> {
    let allowed = await this.api.canShare(fileId).catch((error: unknown) => {
      // Gone since the scope check: as much the account's own answer as "cannot share".
      if (isInsufficientScope(error) || !isFileInvisible(error)) throw error;
      return false;
    });
    if (allowed) return;
    await this.authorizeAccountRelative("Check Google Drive file access",
      `Check whether the connected account can change who has access to Drive file ${fileId}.`);
    throw new Error(`The connected account cannot change who has access to Drive file ${fileId}, ` +
      "so its sharing cannot be read or changed here.");
  }

  /**
   * A reader of the connected account's own My Drive root, under Drive's alias for it, which asks
   * Drive once however often one scope proof asks it.
   */
  protected myDriveRootReader(): () => Promise<DriveFile> {
    let root: Promise<DriveFile> | undefined;
    return () => (root ??= this.api.getFile(MY_DRIVE_ROOT));
  }

  /**
   * Whether `folder` is the connected account's own My Drive root, which no other account can see.
   * Only a folder with no parent and outside every shared drive can be, and a folder shared with
   * the account whose parent it cannot see is such a folder too, so the root is read and the IDs
   * are compared.
   */
  protected async isOwnMyDriveRoot(
    folder: DriveFile, readRoot: () => Promise<DriveFile> = this.myDriveRootReader(),
  ): Promise<boolean> {
    if (folder.mimeType !== FOLDER_MIME_TYPE || folder.parents?.length || folder.driveId) {
      return false;
    }
    return (await readRoot()).id === folder.id;
  }

  /**
   * Authorizes the scope proof of a write target, reporting `units`: what reading the file
   * reports. A sharing or rename target has two refusals of its own. The connected account's own
   * My Drive root is refused before anything is reported, relative to that account: no other
   * account can see that folder, so its unit would be a requirement nobody passes. A shared
   * drive's root is refused after its units are reported: that it is one is the file's own
   * metadata. A rename target the account cannot rename is refused before the file is reported,
   * with only the units of the folder the refusal shows the file is in, as its one report.
   */
  protected async authorizeTarget(
    file: DriveFile, units: DriveObservation[], purpose: TargetPurpose,
  ): Promise<void> {
    let { roots } = purpose;
    let description =
      `Check current metadata for Drive file ${file.id} to work with its ${purpose.noun}.`;
    if (roots && await this.isOwnMyDriveRoot(file)) {
      await this.authorizeAccountRelative(purpose.title, description);
      throw new Error(roots.myDrive);
    }
    let sharedDriveRoot = file.driveId === file.id ? roots?.sharedDrive : undefined;
    if (purpose.renames && sharedDriveRoot === undefined) {
      await this.requireRenamable(file.id, units.filter(unit => unit.kind === "folder"));
    }
    await this.authorizeUnits(units, purpose.title, description);
    if (sharedDriveRoot !== undefined) throw new Error(sharedDriveRoot);
  }

  /** Authorizes handing the caller `count` ways of access to file `fileId`, reporting `units`. */
  protected authorizeAccess(
    units: DriveObservation[], fileId: string, count: number,
  ): Promise<void> {
    return this.authorizeUnits(units, "Read Google Drive sharing",
      `Read ${count} ${count === 1 ? "way" : "ways"} of access to Drive file ${fileId}.`);
  }

  /**
   * Refuses a file the connected account cannot rename. The answer is that account's own, so a
   * refusal is the call's one report and names no file; `folders` are the units of the folder a
   * refusal shows the file to be in, which a folder binding reports.
   */
  async requireRenamable(fileId: string, folders: DriveObservation[] = []): Promise<void> {
    let [file] = await this.api.getScopeNodes([fileId]);
    if (file?.canRename === true) return;
    await this.authorizeUnits(folders, "Check Google Drive file access",
      `Check whether the connected account can rename Drive file ${fileId}.`);
    throw new Error(`The connected account cannot rename Drive file ${fileId}.`);
  }

  /**
   * Refuses a move the connected account may not make: it must be able to move the file within
   * its drive and to add to the destination, both read in one batch. Either answer is that
   * account's own, so the refusal is the call's one report and names no subresource.
   */
  protected async requireMovable(
    fileId: string, folderId: string, description: string,
  ): Promise<void> {
    let [file, folder] = await this.api.getScopeNodes([fileId, folderId]);
    let refusal: string | undefined;
    if (file?.canMoveItemWithinDrive !== true) refusal = cannotMoveFile(fileId);
    else if (folder?.canAddChildren !== true) refusal = MOVE_CANNOT_ADD;
    if (refusal === undefined) return;
    await this.authorizeAccountRelative(MOVE_TITLE, description);
    throw new Error(refusal);
  }

  /**
   * Refuses a copy the connected account may not make: it must be able to copy the file and to add
   * to `folderId`, both read in one batch. Either answer is that account's own, so the refusal is
   * the call's one report, naming no subresource, and it describes the file alone: the folder may
   * be one the call never named, as the account's own My Drive root under its alias, or the file's
   * parent, is.
   */
  protected async requireCopyable(fileId: string, folderId: string): Promise<void> {
    let [file, folder] = await this.api.getScopeNodes([fileId, folderId]);
    let refusal: string | undefined;
    if (file?.canCopy !== true) refusal = cannotCopyFile(fileId);
    else if (folder?.canAddChildren !== true) refusal = MOVE_CANNOT_ADD;
    if (refusal === undefined) return;
    await this.authorizeAccountRelative(COPY_TITLE, copyDescription(fileId));
    throw new Error(refusal);
  }

  /**
   * Refuses an upload into folder `folderId` when the connected account may not add to it. That
   * answer is the account's own, so the refusal is the call's one report and names no subresource.
   */
  protected async requireAddable(folderId: string, description: string): Promise<void> {
    let [folder] = await this.api.getScopeNodes([folderId]);
    if (folder?.canAddChildren === true) return;
    await this.authorizeAccountRelative(UPLOAD_TITLE, description);
    throw new Error(MOVE_CANNOT_ADD);
  }

  /**
   * A listing that shows, on its last page, the simulated entries `simulated` reads with that
   * page, but for one whose ID Drive returned on this page or an earlier one: a write whose answer
   * was lost may have made its file under the ID its simulation shows, and Drive's file wins, its
   * units and all. `listPage` fetches one page; `entries` turns its files into the entries the
   * caller sees; `authorize` reports a page with the units given, where each simulated entry stands
   * for the units `simulatedUnits` gives it rather than for itself.
   */
  protected listingPager(options: {
    listPage: (pageToken: string | undefined) => Promise<DriveFileList>;
    entries: (files: DriveFile[]) => Promise<DriveEntry[]>;
    simulated?: SimulatedPage;
    simulatedUnits: (simulated: SimulatedEntry) => DriveObservation[];
    authorize: (entries: DriveEntry[], units: DriveObservation[]) => Promise<void>;
  }): Pager<DriveEntry> {
    // The cursor builds and authorizes each page right after fetching it, so this is always the
    // simulated part of the page it is working on.
    let shown: SimulatedEntry[] = [];
    // Every ID Drive returned so far, whatever `entries` makes of its file, kept only by a listing
    // that can show a simulated entry.
    let returned = options.simulated && new Set<string>();
    return new CursorPager<DriveFile, DriveEntry>({
      provider: "Google Drive",
      fetchPage: async pageToken => {
        let fetch = () => options.listPage(pageToken);
        let read = options.simulated ? await options.simulated(fetch) : {page: await fetch(), shown: []};
        let {files, nextPageToken} = read.page;
        if (returned) {
          for (let {id} of files) returned.add(id);
          shown = read.shown.filter(({entry}) => !returned.has(entry.id));
        }
        return {items: files, ...(nextPageToken ? {nextPageToken} : {})};
      },
      buildEntries: async files => [
        ...await options.entries(files), ...shown.map(({entry}) => entry),
      ],
      authorize: async entries => {
        let simulated = new Map(shown.map(item => [item.entry, item]));
        await options.authorize(entries, entries.flatMap(entry => {
          let item = simulated.get(entry);
          return item ? options.simulatedUnits(item) : [{kind: "file" as const, fileId: entry.id}];
        }));
      },
    });
  }

  /**
   * Pages through a file's comments, reporting each page with `units`, which are what reading the
   * file reports, and with the document when the page shows a comment that quotes it. `revalidate`
   * runs before each fetch and again after it, where the file can leave scope.
   */
  protected commentPages(
    fileId: string,
    units: readonly DriveObservation[],
    readPage: CommentPageReader,
    revalidate?: () => Promise<unknown>,
  ): Pager<DriveComment> {
    // Whether the page fetched last shows a comment quoting the document. The cursor runs its
    // calls one at a time and offers only the page it fetched last, having walked past those that
    // hold no comment, so an authorization reads what its own page showed: never what a call that
    // failed, or was refused, fetched and did not disclose.
    let quotesDocument = false;
    return new CursorPager<DriveComment, DriveComment>({
      provider: "Google Drive",
      fetchPage: async pageToken => {
        await revalidate?.();
        let page = await readPage(
          () => this.api.listComments(fileId, pageToken ? {pageToken} : {}));
        quotesDocument = page.quotesDocument === true;
        return {
          items: page.comments, ...(page.nextPageToken ? {nextPageToken: page.nextPageToken} : {}),
        };
      },
      buildEntries: async comments => {
        await revalidate?.();
        return comments;
      },
      authorize: async comments => {
        let document: FileSubresource[] = quotesDocument ? [{kind: "document", fileId}] : [];
        await this.authorize({
          title: "Read Google Drive comments",
          description: `Read ${comments.length} ${comments.length === 1 ? "comment" : "comments"} ` +
            `on Drive file ${fileId}.`,
          subresources: fileSubresourceIds([...units, ...document]),
        });
      },
    });
  }

  /** Current metadata for one file, or `undefined` when it is invisible to this account. */
  protected async tryFetchFile(fileId: string): Promise<DriveFile | undefined> {
    try {
      return await this.api.getFile(fileId);
    } catch (error) {
      if (isInsufficientScope(error)) throw error;
      if (isFileInvisible(error)) return undefined;
      throw error;
    }
  }

  /**
   * Whether Drive holds a file under `fileId` that this account can see, wherever it is: a check
   * for the session's own decision that hands nothing of the file over, so it reports nothing. A
   * session that then answers with the file reads and reports it as any other.
   */
  async holds(fileId: string): Promise<boolean> {
    return (await this.tryFetchFile(fileId))?.id === fileId;
  }

  /**
   * The per-page authorization rule: disclose the page, empty or not.
   *
   * `revalidate` runs first where the scope can move under the cursor, and `baseUnits` are the
   * units every page of that scope also discloses.
   */
  protected pageAuthorizer(
    scope: DriveBindingScope,
    query: DriveListFilesOptions,
    options: {
      revalidate?: () => Promise<unknown>;
      baseUnits?: readonly DriveObservation[];
    } = {},
  ): (entries: DriveEntry[], units?: DriveObservation[]) => Promise<void> {
    return async (entries, units) => {
      await options.revalidate?.();
      await this.authorizeUnits(
        [
          ...(options.baseUnits ?? []),
          ...units ?? entries.map(entry => ({kind: "file" as const, fileId: entry.id})),
        ],
        "Read Google Drive metadata",
        listingDescription(scope, query, entries.length),
      );
    };
  }
}

/** Scope enforcement, pagination, mapping, and observation authorization for account/file sessions. */
export class DriveSessionCore extends DriveCoreBase {
  readonly pathFolderIds = undefined;
  #scope: DriveSessionScope;

  constructor(options: DriveSessionCoreOptions) {
    super(options);
    this.#scope = options.scope;
  }

  async getScope(): Promise<DriveScope> {
    if (this.#scope.kind === "account") return {kind: "account", access: this.access};
    let file = await this.#fetchFile(this.#scope.fileId);
    if (file.id !== this.#scope.fileId) outsideScope();
    await this.authorizeFiles([file.id], "Read Google Drive scope",
      "Read the current name of the connected Drive file.");
    return {kind: "file", fileId: file.id, name: file.name, access: this.access};
  }

  /**
   * A listing of the account, or of the one folder `directParentId` names, which also shows on
   * its last page the simulated entries `simulated` reads for that folder.
   */
  async list(
    options: DriveListOptions = {}, simulated?: SimulatedListing,
  ): Promise<Pager<DriveEntry>> {
    let directParentId = narrowingParentId(options.directParentId);
    if (directParentId) await this.#assertParent(directParentId);
    if (this.#scope.kind === "file") return this.#exactFileCursor();
    return this.#cursor({
      ...(directParentId ? {directParentIds: [directParentId]} : {}),
      orderBy: orderBy(options.order),
    }, directParentId && simulated ? fetch => simulated(directParentId, fetch) : undefined);
  }

  async search(query: DriveSearchQuery): Promise<Pager<DriveEntry>> {
    rejectChildFolders(query);
    if (this.#scope.kind === "file") {
      throw new Error(
        "A single-file Drive binding cannot be searched; use getEntry() to read the bound file.");
    }
    let normalized = normalizeSearch(query);
    if (normalized.directParentId) await this.#assertParent(normalized.directParentId);
    let {directParentId, ...filters} = normalized;
    return this.#cursor({
      ...filters,
      ...(directParentId ? {directParentIds: [directParentId]} : {}),
      orderBy: normalized.fullTextContains ? null : orderBy(normalized.order),
    });
  }

  async getEntry(fileId: string): Promise<DriveEntry> {
    if (this.#scope.kind === "file" && fileId !== this.#scope.fileId) outsideScope();
    let file = await this.#fetchFile(fileId);
    if (file.id !== fileId) outsideScope();
    await this.authorizeFiles([file.id], "Read Google Drive metadata",
      `Read metadata for Drive file ${file.id}.`);
    return driveFileToEntry(file);
  }

  async openFile(fileId: string, description: string): Promise<DriveFile> {
    if (this.#scope.kind === "file" && fileId !== this.#scope.fileId) outsideScope();
    let file = await this.#fetchFile(fileId);
    if (file.id !== fileId) outsideScope();
    await this.authorizeFiles([file.id], `Open ${description} from Google Drive`,
      `Check current metadata for Drive file ${file.id} and open it as a ${description}.`);
    return file;
  }

  /** Whether this session can show a simulated entry at all: a single-file binding shows none. */
  shows(_simulated: SimulatedEntry): boolean {
    return this.#scope.kind !== "file";
  }

  /**
   * Refuses Drive file `fileId` with `refuse` unless this session reaches it, reporting nothing:
   * a single-file binding reaches its file alone. The read that follows proves and reports it.
   */
  async requireReach(fileId: string, refuse: () => never): Promise<void> {
    if (this.#scope.kind === "file" && fileId !== this.#scope.fileId) refuse();
  }

  /**
   * Reports a read of a simulated entry: the file a copy or an export comes from, and the folder it
   * goes into. It has no sharing of its own, so who could see it is who can list that folder, as a
   * listing of it reports, the account's own My Drive root included. One this session cannot show
   * ({@link shows}) is refused with `refuse`.
   */
  async authorizeSimulated(
    simulated: SimulatedEntry, title: string, description: string,
    refuse: () => never = outsideScope, beforeReport?: () => Promise<void>,
  ): Promise<void> {
    if (!this.shows(simulated)) refuse();
    await beforeReport?.();
    await this.authorizeUnits(simulatedUnits(simulated), title, description);
  }

  /**
   * Validate and authorize copying one file into `folderId`, which may name the top level of the
   * account's own My Drive by Drive's alias for it, or, when it is omitted, into the one folder the
   * file is in.
   *
   * The call reports once, as {@link moveTarget} does: an objective fact about the file or the
   * destination with the units it is a fact about, and what the connected account alone answers
   * with no subresource; a refusal never reports the account's own My Drive root. A copy that is
   * proved reports what showing it reports ({@link copyUnits}), since the call returns its entry.
   */
  async copyTarget(fileId: string, folderId?: string): Promise<DriveCopyTarget> {
    if (this.#scope.kind === "file") throw new Error(COPY_SINGLE_FILE);
    let file = await this.#fetchFile(fileId);
    if (file.id !== fileId) outsideScope();
    let refuse = async (fileIds: readonly string[], message: string, to?: string): Promise<never> => {
      await this.authorizeFiles(fileIds, COPY_TITLE, copyDescription(file.id, to));
      throw new Error(message);
    };
    let refuseAccountRelative = async (message: string, to?: string): Promise<never> => {
      await this.authorizeAccountRelative(COPY_TITLE, copyDescription(file.id, to));
      throw new Error(message);
    };
    if (file.trashed !== false) return refuse([file.id], COPY_TRASHED);
    if (file.mimeType === FOLDER_MIME_TYPE) return refuse([file.id], COPY_FOLDER);
    if (file.mimeType === SHORTCUT_MIME_TYPE) return refuse([file.id], COPY_SHORTCUT);

    let readRoot = this.myDriveRootReader();
    let destination: DriveFile;
    if (folderId === undefined) {
      let parents = file.parents ?? [];
      if (parents.length > 1) return refuse([file.id], COPY_NEEDS_FOLDER);
      // Drive lists no parent for a file shared from a folder this account cannot see.
      let parent = parents.length ? await this.tryFetchFile(parents[0]) : undefined;
      if (!parent || parent.id !== parents[0]) return refuseAccountRelative(COPY_NEEDS_FOLDER);
      destination = parent;
    } else {
      destination = await this.#namedFolder(folderId, readRoot);
    }
    let toMyDrive = folderId === MY_DRIVE_ROOT || await this.isOwnMyDriveRoot(destination, readRoot);
    let reported = toMyDrive ? [file.id] : [file.id, destination.id];
    if (destination.mimeType !== FOLDER_MIME_TYPE) {
      return refuse(reported, MOVE_NOT_A_FOLDER, destination.id);
    }
    // Google would make the copy, live in a folder no listing shows.
    if (destination.trashed !== false) return refuse(reported, COPY_INTO_TRASH, destination.id);

    await this.requireCopyable(file.id, destination.id);
    await this.authorizeUnits(
      copyUnits(file.id, destination.id), COPY_TITLE, copyDescription(file.id, destination.id));
    return copyTarget(file, destination, toMyDrive);
  }

  /**
   * Validate and authorize uploading a file named `name` into `folderId`, which may name the top
   * level of the account's own My Drive by Drive's alias for it. Returns the destination with the
   * live files already named `name` in it.
   *
   * The call reports once: the destination as a file and as a folder whose contents were searched,
   * with each file found there, and what the connected account alone answers with no subresource.
   * The account's own My Drive root is reported only as a folder whose contents were searched, as
   * a listing of it is: no other account can see its metadata, but a search tells what it holds.
   * A destination refused as no folder, or as one in the trash, is reported as the file it is,
   * since nothing was searched: only its metadata tells that.
   */
  async uploadTarget(folderId: string | undefined, name: string): Promise<DriveUploadInto> {
    if (this.#scope.kind === "file") throw new Error(UPLOAD_SINGLE_FILE);
    if (folderId === undefined) throw new Error(UPLOAD_NEEDS_FOLDER);
    let readRoot = this.myDriveRootReader();
    let destination = await this.#namedFolder(folderId, readRoot);
    let toMyDrive = folderId === MY_DRIVE_ROOT || await this.isOwnMyDriveRoot(destination, readRoot);
    let units: DriveObservation[] = [
      ...toMyDrive ? [] : [{kind: "file" as const, fileId: destination.id}],
      {kind: "folder", fileId: destination.id},
    ];
    let description = uploadDescription(destination.id);
    let refusal = destination.mimeType !== FOLDER_MIME_TYPE ? MOVE_NOT_A_FOLDER
      : destination.trashed !== false ? UPLOAD_INTO_TRASH : undefined;
    if (refusal !== undefined) {
      await this.authorizeUnits([{kind: "file", fileId: destination.id}], UPLOAD_TITLE, description);
      throw new Error(refusal);
    }
    // The account's own answer, reported with no subresource: so of the folder the call named.
    await this.requireAddable(destination.id, uploadDescription(folderId));
    let named = await this.api.findNamed(destination.id, name, corpusOf(destination.driveId));
    await this.authorizeUnits(
      [...units, ...named.map(file => ({kind: "file" as const, fileId: file.id}))],
      UPLOAD_TITLE, description);
    return {...uploadDestination(destination, toMyDrive), named};
  }

  /**
   * Folder `folderId`, or the account's own My Drive root when it is Drive's alias for that, which
   * is resolved here and held by its own ID from here on.
   */
  async #namedFolder(folderId: string, readRoot: () => Promise<DriveFile>): Promise<DriveFile> {
    if (folderId === MY_DRIVE_ROOT) return readRoot();
    let destination = await this.#fetchFile(folderId);
    if (destination.id !== folderId) outsideScope();
    return destination;
  }

  /**
   * An account or exact-file capability's scope cannot move, so its reads need no live scope check
   * and re-read no metadata for `unchanged` to see. Each reports the file it reads;
   * openNativeFile() already reported its Drive metadata.
   */
  nativeRead(
    fileId: string, expectedMimeType: string, {content, beforeReport}: NativeReadOptions = {},
  ): NativeRead {
    return unguardedNativeRead(async observation => {
      await beforeReport?.();
      await this.authorize(observation);
    }, [nativeSubresource(fileId, expectedMimeType, content)]);
  }

  /** Validate and authorize one file whose comments are about to be read or written. */
  async commentTarget(fileId: string): Promise<DriveWriteTarget> {
    return this.#writeTarget(fileId, COMMENT_TARGET);
  }

  /** Validate and authorize one file or folder whose sharing is about to be read or changed. */
  async sharingTarget(fileId: string): Promise<DriveWriteTarget> {
    return this.#writeTarget(fileId, SHARING_TARGET);
  }

  /** Validate and authorize one file or folder that is about to be renamed. */
  async renameTarget(fileId: string): Promise<DriveWriteTarget> {
    return this.#writeTarget(fileId, RENAME_TARGET);
  }

  /**
   * Proves a {@link sharingTarget} again once its permissions are read. This binding reaches a
   * file by its ID wherever the file is, so nothing that happened during the read is left to prove.
   */
  revalidateSharingTarget(_target: DriveWriteTarget): Promise<void> {
    return Promise.resolve();
  }

  /** Authorize handing the caller `count` ways of access to a {@link sharingTarget}. */
  authorizeAccessList(target: DriveWriteTarget, count: number): Promise<void> {
    return this.authorizeAccess([{kind: "file", fileId: target.fileId}], target.fileId, count);
  }

  /** The scope proof of a write target: a file this binding reaches, under the ID asked for. */
  async #writeTarget(fileId: string, purpose: TargetPurpose): Promise<DriveWriteTarget> {
    if (this.#scope.kind === "file" && fileId !== this.#scope.fileId) outsideScope();
    let file = await this.#fetchFile(fileId);
    if (file.id !== fileId) outsideScope();
    await this.authorizeTarget(file, [{kind: "file", fileId: file.id}], purpose);
    return writeTarget(file);
  }

  /**
   * Validate and authorize moving one file or folder into `folderId`, which may name the top level
   * of the account's own My Drive by Drive's alias for it.
   *
   * The call reports once. An objective fact about the file or the destination is reported with
   * the units it is a fact about, and so is a move that is proved. What the connected account
   * alone answers (a file in no folder it can see, a move it may not make) reports no subresource.
   * The folder the file leaves is never reported, and neither is the account's own My Drive root:
   * no other account can see that folder.
   */
  async moveTarget(fileId: string, folderId: string): Promise<DriveMoveTarget> {
    if (this.#scope.kind === "file") throw new Error(MOVE_SINGLE_FILE);
    if (folderId === fileId) throw new Error(MOVE_INTO_ITSELF);
    let file = await this.#fetchFile(fileId);
    if (file.id !== fileId) outsideScope();
    // The alias is resolved here and the root is held by its own ID from here on: a batched read
    // of the alias answers under another ID than the one asked for.
    let readRoot = this.myDriveRootReader();
    let aliased = folderId === MY_DRIVE_ROOT;
    let destination = aliased ? await readRoot() : await this.#fetchFile(folderId);
    if (!aliased && destination.id !== folderId) outsideScope();

    let description = moveDescription(file.id, destination.id);
    // An objective fact about the files named, which are reported before it is said.
    let refuse = async (fileIds: readonly string[], message: string): Promise<never> => {
      await this.authorizeFiles(fileIds, MOVE_TITLE, description);
      throw new Error(message);
    };
    // The connected account's own answer, which no other account's access decides.
    let refuseAccountRelative = async (message: string): Promise<never> => {
      await this.authorizeAccountRelative(MOVE_TITLE, description);
      throw new Error(message);
    };

    // A file reads as live only when Drive says so, as everywhere a scope is proved.
    if (file.trashed !== false) return refuse([file.id], MOVE_TRASHED);
    let parents = file.parents ?? [];
    if (parents.length > 1) return refuse([file.id], MOVE_NOT_ONE_FOLDER);
    // Drive lists no parent for a file shared from a folder this account cannot see, so a file
    // with none is this account's answer, as a parent it cannot see is.
    if (!parents.length) return refuseAccountRelative(MOVE_NOT_ONE_FOLDER);
    let source = await this.tryFetchFile(parents[0]);
    if (!source || source.id !== parents[0]) return refuseAccountRelative(MOVE_NOT_ONE_FOLDER);
    // A folder put in the trash says so some seconds before what it holds does, and a file moved
    // out in those seconds lands in its destination in the trash.
    if (source.trashed !== false) return refuse([file.id], MOVE_TRASHED);

    let fromMyDrive = await this.isOwnMyDriveRoot(source, readRoot);
    let toMyDrive = aliased || await this.isOwnMyDriveRoot(destination, readRoot);
    let reported = toMyDrive ? [file.id] : [file.id, destination.id];
    if (destination.mimeType !== FOLDER_MIME_TYPE) return refuse(reported, MOVE_NOT_A_FOLDER);
    // Google would make this move, and the file would then read as live in a folder no listing
    // shows, so the refusal is this binding's own and says the cause.
    if (destination.trashed !== false) return refuse(reported, MOVE_INTO_TRASH);
    if (destination.id === source.id) return refuse(reported, MOVE_ALREADY_THERE);
    // Both outside every shared drive counts as the same drive.
    if (destination.driveId !== file.driveId) return refuse(reported, MOVE_OTHER_DRIVE);

    await this.requireMovable(file.id, destination.id, description);
    await this.authorizeFiles(reported, MOVE_TITLE, description);
    return {
      fileId: file.id,
      name: file.name,
      isFolder: file.mimeType === FOLDER_MIME_TYPE,
      fromFolderId: source.id,
      toFolderId: destination.id,
      ...(toMyDrive ? {toMyDrive: true} : {toName: destination.name}),
      ...(fromMyDrive ? {fromMyDrive: true} : {}),
    };
  }

  /** A {@link commentTarget}'s comments, page by page. */
  commentPager(fileId: string, readPage: CommentPageReader): Pager<DriveComment> {
    return this.commentPages(fileId, [{kind: "file", fileId}], readPage);
  }

  async #cursor(
    query: DriveListFilesOptions, simulated?: SimulatedPage,
  ): Promise<Pager<DriveEntry>> {
    return this.listingPager({
      listPage: pageToken => this.api.listFiles({...query, corpus: {kind: "user"}, pageToken}),
      entries: async files => files.map(file => driveFileToEntry(file)),
      ...(simulated ? {simulated} : {}),
      simulatedUnits,
      authorize: this.pageAuthorizer(this.#scope, query),
    });
  }

  #exactFileCursor(): Pager<DriveEntry> {
    let fileId = this.#scope.kind === "file" ? this.#scope.fileId : outsideScope();
    return new CursorPager<DriveFile, DriveEntry>({
      provider: "Google Drive",
      fetchPage: async () => ({items: [await this.api.getFile(fileId)]}),
      buildEntries: async files => {
        if (files.length !== 1 || files[0].id !== fileId) outsideScope();
        return files[0].trashed === false ? [driveFileToEntry(files[0])] : [];
      },
      authorize: async () => this.authorizeFiles([fileId], "Read Google Drive metadata",
        `Read metadata for Drive file ${fileId}.`),
    });
  }

  async #assertParent(parentId: string): Promise<void> {
    if (this.#scope.kind === "file") outsideScope();
    let parent = await this.#fetchFile(parentId);
    if (parent.id !== parentId) outsideScope();
    let title = "Check Google Drive folder";
    let description = "Check that the requested parent folder belongs to this Drive binding.";
    if (!isListableFolderFile(parent)) {
      // On a live folder only `canListChildren` is relative to the connected account; a
      // non-folder or a trashed one is an objective refusal a listing would disclose anyway.
      if (parent.mimeType === FOLDER_MIME_TYPE && parent.trashed === false) {
        await this.authorizeAccountRelative(title, description);
      } else {
        await this.authorizeFiles([parent.id], title, description);
      }
      throw new Error("directParentId must identify a folder whose children can be listed");
    }
    // A folder unit, not a file: the disclosure is that this account can list the folder, which a
    // metadata-only observer must fail rather than pass vacuously.
    await this.authorizeUnits([{kind: "folder", fileId: parent.id}], title, description);
  }

  /**
   * Report an account-relative refusal without retaining an unsatisfiable file requirement.
   * Hide Google's per-file reason so a failed probe discloses no file metadata.
   */
  async #fetchFile(fileId: string): Promise<DriveFile> {
    try {
      return await this.api.getFile(fileId);
    } catch (error) {
      // A missing OAuth scope is an account-wide failure, not an invisible-file result.
      if (isInsufficientScope(error)) throw error;
      if (this.#scope.kind === "account" && isFileInvisible(error)) {
        // Not the ID, which the gatekeeper may have resolved itself, as a made copy's alias.
        await this.authorizeAccountRelative("Check Google Drive file access",
          "Check whether the connected account can access a Drive file.");
        // Do not expose the provider's file-specific reason through the RPC error's cause.
        // eslint-disable-next-line preserve-caught-error
        throw new Error("The requested Drive file is unavailable to the connected account.");
      }
      throw error;
    }
  }
}

/** The corpus a folder in `driveId` (a shared drive's, or none for My Drive) is listed in. */
export function corpusOf(driveId: string | undefined): DriveCorpus {
  return driveId ? {kind: "drive", driveId} : {kind: "user"};
}

/** A copy's scope proof as a target: `file`, into `destination`, with a folder binding's path. */
function copyTarget(
  file: DriveFile, destination: DriveFile, toMyDrive: boolean, folderIds?: readonly string[],
): DriveCopyTarget {
  let {mimeType, size} = driveFileToEntry(file);
  return {
    fileId: file.id,
    name: file.name,
    mimeType,
    ...(size === undefined ? {} : {size}),
    ...uploadDestination(destination, toMyDrive, folderIds),
    ...(file.capabilities?.canDownload === true ? {canDownload: true} : {}),
  };
}

/** The folder a copy or an upload goes into, as its scope proof found it. */
function uploadDestination(
  destination: DriveFile, toMyDrive: boolean, folderIds?: readonly string[],
): DriveUploadDestination {
  return {
    toFolderId: destination.id,
    ...(toMyDrive ? {toMyDrive: true} : {toName: destination.name}),
    ...(destination.driveId ? {driveId: destination.driveId} : {}),
    ...(folderIds ? {folderIds: [...folderIds]} : {}),
  };
}

/**
 * The positioned folder is the only parent a folder binding searches, so a caller-supplied one is
 * refused rather than dropped: the provider call overrides it, but it would still reach the
 * observation description and report a folder that was never read.
 */
function rejectDirectParent(query: DriveFolderListOptions | DriveFolderSearchQuery): void {
  if ((query as DriveSearchQuery).directParentId !== undefined) {
    throw new Error("A Drive folder binding is already scoped; directParentId is not accepted.");
  }
}

/** Only a positioned folder has child folders to search, so an account caller is refused here. */
function rejectChildFolders(query: DriveSearchQuery): void {
  if ((query as DriveFolderSearchQuery).childFolderIds !== undefined) {
    throw new Error(
      "Only a Drive folder binding can search child folders; childFolderIds is not accepted.");
  }
}

/** Direct-child Drive access positioned at one provider-validated folder path. */
export class DriveFolderSessionCore extends DriveCoreBase {
  #location: FolderLocation;
  #refused: DriveFolderSessionCoreOptions["refused"];

  constructor(options: DriveFolderSessionCoreOptions) {
    super(options);
    let {folderIds, shortcuts} = options.location;
    this.#location = {folderIds: [...folderIds], ...(shortcuts ? {shortcuts: {...shortcuts}} : {})};
    this.#refused = options.refused;
  }

  async getScope(): Promise<DriveScope> {
    let path = await this.#readLocation();
    let folder = await this.#readCurrentFolder(path);
    await this.#readLocation();
    await this.authorizeUnits([this.#folderObservation()], "Read Google Drive scope",
      "Read the current name of the connected Drive folder.");
    let folderIds = this.#location.folderIds;
    return {
      kind: "folder", folderId: folder.id, rootFolderId: this.#rootId(),
      ...(folderIds.length > 1 ? {parentFolderId: folderIds[folderIds.length - 2]} : {}),
      // A folder opened through a shortcut refuses every write, so it says it is read-only.
      name: folder.name, access: this.#location.shortcuts ? "read" : this.access,
    };
  }

  /**
   * A listing of the positioned folder, which also shows on its last page the simulated entries
   * `simulated` reads for it.
   */
  async list(
    options: DriveFolderListOptions = {}, simulated?: SimulatedListing,
  ): Promise<Pager<DriveEntry>> {
    rejectDirectParent(options);
    let folderId = this.#currentFolderId();
    // The files waiting copies copy are proved with the queue read on both sides of the proof,
    // and then the positioned folder, which the page's entries and report reuse: a copy decided
    // while the folder is proved is read again with the page, and a folder that leaves the binding
    // while the files are proved is caught.
    return this.#cursor({orderBy: orderBy(options.order)}, undefined, simulated &&
      (sinceFetch => fetch => simulated(folderId, fetch, async shown => {
        let kept = await this.#withSources(shown);
        await sinceFetch();
        return kept;
      })));
  }

  async search(query: DriveFolderSearchQuery): Promise<Pager<DriveEntry>> {
    rejectDirectParent(query);
    let {childFolderIds, ...filters} = query;
    let children = narrowingChildFolderIds(childFolderIds);
    let normalized = normalizeSearch(filters);
    return this.#cursor({
      ...normalized,
      orderBy: normalized.fullTextContains ? null : orderBy(normalized.order),
    }, children);
  }

  async getEntry(fileId: string): Promise<DriveEntry> {
    let {file} = await this.#requireChild(fileId, outsideScope, true);
    await this.authorizeUnits(
      [this.#folderObservation(), {kind: "file", fileId: file.id}],
      "Read Google Drive metadata", `Read metadata for Drive file ${file.id}.`);
    return driveFileToEntry(file);
  }

  /**
   * Whether this session could show a simulated entry, before anything is read: only one that
   * goes into the positioned folder, as the file once made would.
   */
  shows(simulated: SimulatedEntry): boolean {
    return simulated.entry.parentId === this.#currentFolderId();
  }

  /**
   * Reports a read of a simulated entry that the positioned folder would hold: the folder, as every
   * read here does, and the file a copy or an export comes from. One that goes anywhere else is
   * outside this folder ({@link shows}), as the file once made would be, and so is one whose
   * source has left the folder it was queued from: both are refused with `refuse`, before anything
   * is reported. The saved path is proved together with the source, in the lookup that proves it.
   */
  async authorizeSimulated(
    simulated: SimulatedEntry, title: string, description: string,
    refuse: () => never = outsideScope, beforeReport?: () => Promise<void>,
  ): Promise<void> {
    if (!this.shows(simulated)) refuse();
    if (!(await this.#withSources([simulated], this.#location)).length) refuse();
    await beforeReport?.();
    await this.authorizeUnits(
      [this.#folderObservation(), ...sourceUnits(simulated)], title, description);
  }

  /**
   * Those of `shown` whose source is still a live direct child of the folder it was queued from,
   * on a saved path that still leads there from the bound root, proved in one batch: a copy or an
   * export of a file that has left this binding is not shown, as the file is not. The file need
   * not be in the folder the entry goes into. An upload has no source, so it is always kept.
   * Given `location`, the batch proves it too, refusing all of `shown` as outside the scope when
   * it no longer leads from the bound root.
   */
  async #withSources(
    shown: readonly SimulatedEntry[], location?: FolderLocation,
  ): Promise<SimulatedEntry[]> {
    let sources = shown.map(({content}) => content.kind === "upload" ? undefined : content);
    let ids = [...new Set([
      ...location ? [...location.folderIds, ...Object.values(location.shortcuts ?? {})] : [],
      ...sources.flatMap(source => source ? [...(source.folderIds ?? []), source.sourceId] : []),
    ])];
    let read = ids.length ? await this.api.getScopeNodes(ids) : [];
    let nodes = new Map(ids.map((id, index) => [id, read[index]]));
    // Handed the nodes already read, a location check can only refuse.
    let fromBatch = async (asked: readonly string[]) => asked.map(id => nodes.get(id));
    if (location) await readFolderLocation(location, fromBatch);
    let kept: SimulatedEntry[] = [];
    for (let [index, simulated] of shown.entries()) {
      let source = sources[index];
      if (!source) {
        kept.push(simulated);
        continue;
      }
      let {sourceId, folderIds} = source;
      if (!folderIds || folderIds[0] !== this.#rootId()) continue;
      let path = await readFolderLocation({folderIds}, fromBatch).catch(() => undefined);
      let node = nodes.get(sourceId);
      let folder = path?.at(-1);
      if (node && folder && isDirectChild(node, folder)) kept.push(simulated);
    }
    return kept;
  }

  /**
   * Only a live direct child of the positioned folder, or the target of a shortcut that is one,
   * can be opened.
   */
  async openFile(fileId: string, description: string): Promise<DriveFile> {
    let {file} = await this.#requireChild(fileId, outsideScope, true);
    await this.authorizeUnits(
      [this.#folderObservation(), {kind: "file", fileId: file.id}],
      `Open ${description} from Google Drive`,
      `Check current metadata for Drive file ${file.id} and open it as a ${description}.`,
    );
    return file;
  }

  /**
   * Disclose why a folder cannot stand as a parent here, then refuse, with `refuse`.
   *
   * Only `canListChildren` is relative to the connected account; a non-folder or a trashed one is
   * an objective refusal `list()` would disclose anyway, so it is reported as a file unit.
   */
  async #refuseUnlistable(
    node: DriveScopeNode, refuse: () => never = outsideScope,
  ): Promise<never> {
    let title = "Check Google Drive folder";
    let description = "Check whether a requested folder can be opened here.";
    if (node.mimeType === FOLDER_MIME_TYPE) await this.authorizeAccountRelative(title, description);
    else {
      await this.authorizeUnits(
        [this.#folderObservation(), {kind: "file", fileId: node.id}], title, description);
    }
    refuse();
  }

  /**
   * One live direct child that is a folder whose children can be listed, which is what a folder
   * must be to be moved into here. Any other answer about `folderId` is disclosed as
   * {@link #requireDirectFile} and {@link #refuseUnlistable} disclose it, then refused with
   * `refuse`.
   */
  async #requireChildFolder(
    folderId: string, refuse: () => never = outsideScope,
  ): Promise<DriveFile> {
    let folder = await this.#requireDirectFile(folderId, refuse);
    if (!isListableFolderFile(folder)) await this.#refuseUnlistable(folder, refuse);
    return folder;
  }

  /**
   * Open one live, listable direct child folder, or the target of a shortcut that is one, and
   * append its checked path edge, naming the shortcut if it took one.
   */
  async openFolder(folderId: string): Promise<FolderLocation> {
    let {file: folder, shortcutId} = await this.#requireChild(folderId, outsideScope, true);
    if (!isListableFolderFile(folder)) await this.#refuseUnlistable(folder);
    await this.authorizeUnits(
      [this.#folderObservation(), {kind: "folder", fileId: folder.id}],
      "Open Google Drive folder", `Open direct child folder ${folder.id}.`);
    let {folderIds, shortcuts} = this.#location;
    if (shortcutId !== undefined) shortcuts = {...shortcuts, [folder.id]: shortcutId};
    return {folderIds: [...folderIds, folder.id], ...(shortcuts ? {shortcuts} : {})};
  }

  /** Validate and authorize one direct child whose comments are about to be read or written. */
  async commentTarget(fileId: string): Promise<DriveWriteTarget> {
    return this.#writeTarget(fileId, COMMENT_TARGET);
  }

  /**
   * Validate and authorize one direct child, or the positioned folder itself, whose sharing is
   * about to be read or changed.
   */
  async sharingTarget(fileId: string): Promise<DriveWriteTarget> {
    return this.#writeTarget(fileId, SHARING_TARGET);
  }

  /**
   * Validate and authorize one direct child, or the positioned folder itself, that is about to be
   * renamed.
   */
  async renameTarget(fileId: string): Promise<DriveWriteTarget> {
    return this.#writeTarget(fileId, RENAME_TARGET);
  }

  /**
   * Proves a {@link sharingTarget} again once its permissions are read: the saved path, and that
   * the target is still a live direct child or the positioned folder. A file moved out of the
   * folder during the read lists the sharing of the folder it went to, which is outside this
   * binding, so the call ends here, before anything is returned, refused or queued from that list.
   */
  async revalidateSharingTarget(target: DriveWriteTarget): Promise<void> {
    await this.#readTarget(target.fileId, target.self === true);
  }

  /** Authorize handing the caller `count` ways of access to a {@link sharingTarget}. */
  authorizeAccessList(target: DriveWriteTarget, count: number): Promise<void> {
    return this.authorizeAccess(
      [this.#folderObservation(), {kind: "file", fileId: target.fileId}], target.fileId, count);
  }

  /**
   * A write target as it stands now: a live direct child or, with `self`, the positioned folder,
   * with the saved path proved before the read and again after it.
   */
  async #readTarget(fileId: string, self: boolean): Promise<DriveFile> {
    if (!self) return this.#requireDirectFile(fileId);
    let folder = await this.#readCurrentFolder(await this.#readLocation());
    await this.#readLocation();
    return folder;
  }

  /**
   * The scope proof of a write target: a live direct child or, where the purpose allows it, the
   * positioned folder itself. Either reports the positioned folder and the target.
   */
  async #writeTarget(fileId: string, purpose: TargetPurpose): Promise<DriveWriteTarget> {
    let self = purpose.allowSelf && fileId === this.#currentFolderId();
    let file = await this.#readTarget(fileId, self);
    await this.authorizeTarget(
      file, [this.#folderObservation(), {kind: "file", fileId: file.id}], purpose);
    return writeTarget(
      file, {folderIds: [...this.#location.folderIds], ...(self ? {self: true} : {})});
  }

  /**
   * Validate and authorize moving one live direct child into `folderId`: a live direct child
   * folder that can be listed, or the folder this one was opened from. Nothing above the bound
   * root is reachable, since the root's saved path has no previous folder.
   *
   * A destination that is neither is refused after exactly what {@link openFolder} discloses of a
   * child it refuses. A move the connected account may not make reports no subresource, and a
   * move that is proved reports the positioned folder, the file and the destination. The
   * destination is left out when it is the connected account's own My Drive root, which a binding
   * connected to that folder has above its first child folders: no other account can see it.
   */
  async moveTarget(fileId: string, folderId: string): Promise<DriveMoveTarget> {
    if (folderId === fileId) throw new Error(MOVE_INTO_ITSELF);
    let file = await this.#requireDirectFile(fileId);
    let folderIds = this.#location.folderIds;
    let destination: DriveFile;
    let toMyDrive = false;
    if (folderIds.length > 1 && folderId === folderIds[folderIds.length - 2]) {
      // The saved path's previous folder, proved with the path. It is read for its name, and to
      // tell whether it is the account's own My Drive root, which a child folder never is.
      let previous = await this.tryFetchFile(folderId);
      if (!previous || previous.id !== folderId) outsideScope();
      destination = previous;
      toMyDrive = await this.isOwnMyDriveRoot(previous);
    } else {
      destination = await this.#requireChildFolder(folderId, refuseFolderDestination);
    }
    let description = moveDescription(file.id, destination.id);
    await this.requireMovable(file.id, destination.id, description);
    // The source is the positioned folder, whose name this session's reads already report. The
    // saved path is proved before that read and again after it, as for the folder's own scope.
    let source = await this.#readCurrentFolder(await this.#readLocation());
    await this.#readLocation();
    await this.authorizeUnits(
      [
        this.#folderObservation(), {kind: "file", fileId: file.id},
        ...(toMyDrive ? [] : [{kind: "file" as const, fileId: destination.id}]),
      ],
      MOVE_TITLE, description);
    return {
      fileId: file.id,
      name: file.name,
      isFolder: file.mimeType === FOLDER_MIME_TYPE,
      fromFolderId: source.id,
      toFolderId: destination.id,
      ...(toMyDrive ? {toMyDrive: true} : {toName: destination.name}),
      fromName: source.name,
      folderIds: [...folderIds],
    };
  }

  /**
   * Validate and authorize copying one live direct child, not through a shortcut, into `folderId`:
   * one of the folders {@link #destination} takes.
   *
   * A copy the connected account may not make reports no subresource; one that is proved reports
   * the positioned folder and what showing the copy on an account binding reports
   * ({@link copyUnits}), since the call returns its entry: the file, and the destination as a
   * listing of it reports it, the account's own My Drive root included.
   */
  async copyTarget(fileId: string, folderId?: string): Promise<DriveCopyTarget> {
    let file = await this.#requireDirectFile(fileId);
    let refuse = async (message: string): Promise<never> => {
      await this.authorizeUnits([this.#folderObservation(), {kind: "file", fileId: file.id}],
        COPY_TITLE, copyDescription(file.id));
      throw new Error(message);
    };
    if (file.mimeType === FOLDER_MIME_TYPE) return refuse(COPY_FOLDER);
    if (file.mimeType === SHORTCUT_MIME_TYPE) return refuse(COPY_SHORTCUT);
    let {destination, toMyDrive} = await this.#destination(folderId, refuseCopyDestination);
    await this.requireCopyable(file.id, destination.id);
    await this.authorizeUnits([this.#folderObservation(), ...copyUnits(file.id, destination.id)],
      COPY_TITLE, copyDescription(file.id, destination.id));
    return copyTarget(file, destination, toMyDrive, this.#location.folderIds);
  }

  /**
   * Validate and authorize uploading a file named `name` into `folderId`: one of the folders
   * {@link #destination} takes. Returns the destination with the live files already named `name`
   * in it.
   *
   * An upload the connected account may not make reports no subresource; one that is proved
   * reports the positioned folder, each file found named `name`, and, unless it is the positioned
   * folder, the destination as a folder whose contents were searched, and, unless it is also the
   * account's own My Drive root, as a file. The search's answer is proved by {@link #stillNamed}.
   */
  async uploadTarget(folderId: string | undefined, name: string): Promise<DriveUploadInto> {
    let {destination, positioned, toMyDrive} = await this.#destination(folderId, refuseUploadDestination);
    let description = uploadDescription(destination.id);
    await this.requireAddable(destination.id, description);
    let found = await this.api.findNamed(destination.id, name, corpusOf(destination.driveId));
    let onPath = positioned || destination.id === this.#location.folderIds.at(-2);
    let named = await this.#stillNamed(destination.id, onPath, found);
    await this.authorizeUnits(
      [
        this.#folderObservation(),
        ...(positioned ? [] : [
          ...toMyDrive ? [] : [{kind: "file" as const, fileId: destination.id}],
          {kind: "folder" as const, fileId: destination.id},
        ]),
        ...named.map(file => ({kind: "file" as const, fileId: file.id})),
      ],
      UPLOAD_TITLE, description);
    return {...uploadDestination(destination, toMyDrive, this.#location.folderIds), named};
  }

  /**
   * Those of `found` still live direct children of folder `destinationId`, proved in one batch
   * with the saved path and, unless it is `onPath`, the destination as a listable direct child of
   * the positioned folder: a file moved out of it meanwhile is not named there, and no move of the
   * destination falls between its proof and theirs. A destination that is no longer one is
   * refused as {@link #requireChildFolder} refuses it.
   */
  async #stillNamed(
    destinationId: string, onPath: boolean, found: readonly DriveFile[],
  ): Promise<DriveFile[]> {
    let {folderIds, shortcuts} = this.#location;
    let ids = [...new Set([
      ...folderIds, ...Object.values(shortcuts ?? {}), destinationId, ...found.map(file => file.id),
    ])];
    let read = await this.api.getScopeNodes(ids);
    let nodes = new Map(ids.map((id, index) => [id, read[index]]));
    let path = await readFolderLocation(this.#location,
      async asked => asked.map(id => nodes.get(id)));
    const folder = onPath ? path.find(node => node.id === destinationId) : nodes.get(destinationId);
    let current = path[path.length - 1];
    if (!folder || (!onPath && (!isDirectChild(folder, current) || !isListableFolderNode(folder)))) {
      await this.#requireChildFolder(destinationId, refuseUploadDestination);
      refuseUploadDestination();
    }
    return found.filter(file => {
      let node = nodes.get(file.id);
      return node !== undefined && isDirectChild(node, folder);
    });
  }

  /**
   * The folder a copy or an upload goes into: the positioned folder, which an omitted `folderId`
   * names, a live direct child folder that can be listed, or the folder this one was opened from,
   * the folders {@link moveTarget} may move into and the one it moves out of. A destination that
   * is none of them is refused with `refuse`, as {@link moveTarget} refuses one.
   */
  async #destination(folderId: string | undefined, refuse: () => never): Promise<{
    destination: DriveFile; positioned: boolean; toMyDrive: boolean;
  }> {
    let folderIds = this.#location.folderIds;
    if (folderId === undefined || folderId === this.#currentFolderId()) {
      // As for the folder's own scope, the saved path is proved before the read and after it.
      let destination = await this.#readCurrentFolder(await this.#readLocation());
      await this.#readLocation();
      return {destination, positioned: true, toMyDrive: false};
    }
    if (folderIds.length > 1 && folderId === folderIds[folderIds.length - 2]) {
      // As moveTarget() reads the saved path's previous folder.
      let previous = await this.tryFetchFile(folderId);
      if (!previous || previous.id !== folderId) outsideScope();
      return {destination: previous, positioned: false, toMyDrive: await this.isOwnMyDriveRoot(previous)};
    }
    let destination = await this.#requireChildFolder(folderId, refuse);
    return {destination, positioned: false, toMyDrive: false};
  }

  /**
   * A {@link commentTarget}'s comments, page by page. The saved path and the direct child are
   * proven before each fetch and again after it, so a file moved out mid-listing ends it.
   */
  commentPager(fileId: string, readPage: CommentPageReader): Pager<DriveComment> {
    return this.commentPages(fileId, [this.#folderObservation(), {kind: "file", fileId}], readPage,
      () => this.#requireDirectFile(fileId));
  }

  /**
   * Revalidate the saved path and direct child on every Docs, Sheets, Slides, PDF or file read,
   * which reports the folder it listed and the child it found there as well as the file it read.
   */
  nativeRead(
    fileId: string, expectedMimeType: string,
    {content, unchanged, beforeReport}: NativeReadOptions = {},
  ): NativeRead {
    let subresources = fileSubresourceIds([
      this.#folderObservation(), {kind: "file", fileId},
      nativeSubresource(fileId, expectedMimeType, content),
    ]);
    let requireCurrent = async () => {
      let {file} = await this.#requireChild(fileId, outsideScope, true);
      if (file.mimeType !== expectedMimeType) outsideScope();
      unchanged?.(file);
    };
    return async <T>(fetch: () => Promise<T>, observe: (value: T) => NativeObservation) => {
      await requireCurrent();
      let value = await fetch();
      await requireCurrent();
      await beforeReport?.();
      await this.authorize({...observe(value), subresources});
      return value;
    };
  }

  /**
   * The bound drive is learned from the first page's own revalidation rather than a read taken
   * before the cursor is returned, so calling `list()` and never paging authorizes nothing and
   * discloses nothing about the saved path. `simulated` is handed the page's post-fetch proof, to
   * take where its own checks need it.
   */
  #cursor(
    query: DriveListFilesOptions,
    childFolderIds?: readonly string[],
    simulated?: (sinceFetch: () => Promise<unknown>) => SimulatedPage,
  ): Pager<DriveEntry> {
    let bound: {driveId: string | undefined} | undefined;
    // Revalidated per page: the saved path, plus any named child folders, since one moved out
    // mid-pagination would otherwise keep having its contents disclosed as in scope.
    let readScope = async (): Promise<FolderPageScope> => {
      let path = await this.#readLocation();
      let current = path[path.length - 1];
      bound ??= {driveId: current.driveId};
      if (bound.driveId !== current.driveId) throw new Error(FOLDER_MOVED);
      return {
        driveId: current.driveId,
        parents: childFolderIds
          ? await this.#requireChildFolders(childFolderIds, current)
          : [current],
      };
    };
    // `buildEntries` and the authorizer run back to back with no provider read between them, so
    // they share one post-fetch proof instead of taking the same batches twice.
    let afterFetch: Promise<FolderPageScope> | undefined;
    let sinceFetch = () => (afterFetch ??= readScope());
    let parentIds = childFolderIds ?? [this.#currentFolderId()];
    let audited = childFolderIds ? {...query, directParentIds: childFolderIds} : query;
    return this.listingPager({
      listPage: async pageToken => {
        afterFetch = undefined;
        let {driveId} = await readScope();
        return this.api.listFiles({
          ...query,
          directParentIds: parentIds,
          corpus: corpusOf(driveId),
          pageToken,
        });
      },
      entries: async files => {
        let {parents} = await sinceFetch();
        if (files.some(file => !parents.some(parent => isDirectChild(file, parent)))) outsideScope();
        return files.map(file => driveFileToEntry(file));
      },
      ...(simulated ? {simulated: simulated(sinceFetch)} : {}),
      // The positioned folder every page reports is the folder each of these goes into.
      simulatedUnits: sourceUnits,
      authorize: this.pageAuthorizer(
        {kind: "folder", folderId: this.#currentFolderId()}, audited,
        {revalidate: sinceFetch, baseUnits: [
          this.#folderObservation(),
          ...(childFolderIds ?? []).map(id => ({kind: "folder" as const, fileId: id})),
        ]}),
    });
  }

  /**
   * Prove every named folder is a listable direct child of `current`, in one batch.
   *
   * Same predicate as {@link openFolder}: invisible or live-but-unlistable is relative to the
   * connected account and reported with `subresources: []`, while a non-folder, a trashed one,
   * or a non-child is an objective refusal a listing of this folder would disclose anyway.
   */
  async #requireChildFolders(
    folderIds: readonly string[], current: DriveScopeNode,
  ): Promise<DriveScopeNode[]> {
    let nodes = await this.api.getScopeNodes(folderIds);
    for (let node of nodes) {
      if (!node) {
        await this.authorizeAccountRelative("Check Google Drive folder",
          "Check whether a requested folder is a listable direct child here.");
        outsideScope();
      }
      if (!isDirectChild(node, current)) outsideScope();
      if (!isListableFolderNode(node)) await this.#refuseUnlistable(node);
    }
    return nodes as DriveScopeNode[];
  }

  async #readLocation(): Promise<DriveScopeNode[]> {
    return readFolderLocation(this.#location, ids => this.api.getScopeNodes(ids));
  }

  /**
   * The positioned folder's current metadata. A folder reached through a shortcut is checked
   * against the shortcut by the path proof the caller takes around this read, not as a child.
   */
  async #readCurrentFolder(path: DriveScopeNode[]): Promise<DriveFile> {
    let current = path[path.length - 1];
    let folder = await this.tryFetchFile(current.id);
    let viaShortcut = this.#location.shortcuts?.[current.id] !== undefined;
    if (!folder || folder.id !== current.id || !isListableFolderFile(folder) ||
        folder.driveId !== current.driveId ||
        (path.length > 1 && !viaShortcut && !isDirectChild(folder, path[path.length - 2]))) {
      outsideScope();
    }
    return folder;
  }

  /**
   * Refuses Drive file `fileId` with `refuse` unless this session reaches it as
   * {@link #requireChild} decides, reporting nothing, since the refusal says nothing of the file
   * that an ID naming none would not: the read that follows proves and reports it. A saved path
   * that fails its proof is outside the binding whatever was asked for.
   */
  async requireReach(fileId: string, refuse: () => never): Promise<void> {
    if (!("reached" in await this.#lookUpChild(fileId, true))) refuse();
    await this.#readLocation();
  }

  /** {@link #requireChild} without following shortcuts, as every write's target proof is. */
  async #requireDirectFile(
    fileId: string, refuse: () => never = outsideScope,
  ): Promise<DriveFile> {
    return (await this.#requireChild(fileId, refuse, false)).file;
  }

  /**
   * One live direct child of the positioned folder or, when `followShortcuts`, a live file or
   * folder a shortcut among those children points to, naming that shortcut. The saved path is
   * proved before the read and again after it. An ID that names neither is refused with
   * `refuse`; a saved path that fails its proof is outside the binding whatever was asked for.
   *
   * A shortcut stands for its target as a member of the folder it sits in, so whoever may add
   * to the folder may bring a file into a reader's reach. The disclosure is the target's, and
   * reported as the target: a collaborator must reach it with their own account.
   */
  async #requireChild(
    fileId: string, refuse: () => never, followShortcuts: boolean,
  ): Promise<{file: DriveFile; shortcutId?: string}> {
    let lookup = await this.#lookUpChild(fileId, followShortcuts);
    if (!("reached" in lookup)) {
      let {path, file} = lookup;
      if (!file) {
        // Invisible to this account, an answer relative to it alone. Whether a visible file is a
        // direct child is objective, so refusing that discloses nothing either.
        await this.authorizeAccountRelative(
          "Check Google Drive folder",
          "Check whether a requested file is in this Drive folder, directly or through a shortcut.");
      }
      await this.#refused?.(fileId, file, path);
      refuse();
    }
    await this.#readLocation();
    return lookup.reached;
  }

  /**
   * Drive file `fileId` as {@link #requireChild} finds it, along the saved path it proves first:
   * reached, as the file and the shortcut it was reached through, if any; or not, with the file
   * as Drive answered it (`undefined` for one this account cannot see) and that path.
   */
  async #lookUpChild(
    fileId: string, followShortcuts: boolean,
  ): Promise<
    {reached: {file: DriveFile; shortcutId?: string}} |
    {path: DriveScopeNode[]; file: DriveFile | undefined}
  > {
    let path = await this.#readLocation();
    let current = path[path.length - 1];
    let fetched = await this.tryFetchFile(fileId);
    let file = fetched?.id === fileId ? fetched : undefined;
    if (file && isDirectChild(file, current)) return {reached: {file}};
    // Looked up whether or not this account can see `fileId`, so neither the lookup's answer nor
    // its failure says which.
    let shortcut = followShortcuts
      ? await this.api.findShortcut(current.id, fileId, corpusOf(current.driveId))
      : undefined;
    if (!file || !shortcut || file.trashed !== false || !isShortcutChild(shortcut, file.id, current)) {
      return {path, file};
    }
    return {reached: {file, shortcutId: shortcut.id}};
  }

  #rootId(): string {
    return this.#location.folderIds[0];
  }

  #currentFolderId(): string {
    return this.#location.folderIds[this.#location.folderIds.length - 1];
  }

  get pathFolderIds(): readonly string[] {
    return this.#location.folderIds;
  }

  #folderObservation(): DriveObservation {
    return {kind: "folder", fileId: this.#currentFolderId()};
  }
}
