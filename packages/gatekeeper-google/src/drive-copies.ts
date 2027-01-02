/**
 * Approval-backed Drive copies: what a copy queues, how it is described, how its file and folder
 * are proved when it is approved, how an approved copy is made, and what reads show of one that
 * waits.
 *
 * Drive copies a file server-side, so nothing of its content passes through here. An ordinary file
 * is copied under an ID reserved when the copy is queued: a send repeated after a lost answer is
 * refused with 409 and makes nothing, and the copy is found by that ID, so it is simulated under
 * it. Drive takes no reserved ID for a Google Docs, Sheets or Slides file, which a copy of one, or
 * a conversion of an Office file into one, makes. Such a copy carries a random token in an app
 * property instead, which a look searches for; Drive's search lags, so not finding it proves
 * nothing, and the copy is never sent twice. It is not simulated: its result is shown as
 * `pending:<n>` until it is made, and that ID names the copy afterwards through the made-file
 * record kept here.
 *
 * An exported copy is a Google Docs, Sheets or Slides file exported into another format, as
 * exportFile() reads it, and uploaded as a new file under a reserved ID. The export streams from
 * Drive into the upload, so it too passes through here only a chunk at a time.
 */

import {
  ActionApplyError, ActionOutcomeUnknownError, type ActionDefinition, type JournalEntry,
  type TaggedAction,
} from "@gadgets/gatekeeper-kit/actions";
import { buildDescription, codeSpan } from "@gadgets/gatekeeper-kit/action-description";
import type { ActionKind } from "@gadgets/workshop-shared/gatekeeper";
import {
  CONVERTED_FROM_PROPERTY, COPY_TOKEN_PROPERTY, DriveApiRequestError, FOLDER_MIME_TYPE,
  isListableFolderNode, megabytes, SAVED_PROPERTY, SOURCE_MODIFIED_PROPERTY, UPLOAD_TOKEN_PROPERTY,
  type DriveApi, type DriveMadeFile, type DriveScopeNode,
} from "./drive-api";
import { editedFile } from "./drive-editors";
import { exportMimeType, GOOGLE_NATIVE_PREFIX, readTimed } from "./drive-file-read";
import { isDirectChild } from "./drive-folder-scope";
import {
  corpusOf, GOOGLE_DOC_MIME_TYPE, GOOGLE_SHEET_MIME_TYPE, GOOGLE_SLIDES_MIME_TYPE,
  type SimulatedEntry,
} from "./drive-session";
import type { DriveExportFormat, DriveNativeType } from "./drive-types";
import {
  driveRefusal, isPendingId, lookForToken, PENDING_PREFIX, pendingId, provePath, readForApproval,
  requireWritable, sendOnce, type DriveWritesHost, type QueuedWrite, type RefusalRow,
  type Looked, type ScopeNodeReads, type SendCommit,
} from "./drive-writes";
import { nativeCopyName, officeLabel, type OfficeKind } from "./office-conversion";
import { obsContext } from "./observability";

const logger = obsContext.createLogger({
  component: "gatekeeper.google.drive.copies", vendorId: "google",
});

/** What every copy carries. */
type DriveCopyPayload = {
  /** The file copied. */
  fileId: string;
  /** Its name when queued, as an approval shows it. */
  fileName?: string;
  /** The copy's name, whole: the approval shows all of it. */
  name: string;
  /** The copy's MIME type: the file's own, or the type it is converted or exported to. */
  mimeType: string;
  /** The folder the copy goes into, by its own ID. */
  toFolderId: string;
  /** That folder's name when queued. */
  toName?: string;
  /** That folder is the account's own My Drive root, which the card says in words. */
  toMyDrive?: true;
  /** The shared drive that folder is in, which a copy that waits shows. */
  driveId?: string;
  /** Folder binding: the path from the bound root to the positioned folder, which holds the file. */
  folderIds?: string[];
  /** When it was queued (ISO 8601), which a copy that waits shows as its modification time. */
  queuedAt: string;
};

/** Each Drive copy, by the action kind it is queued as. */
export type DriveCopyActions = {
  /** A copy of a file that is not Google-native, made under an ID reserved when it was queued. */
  copyFile: DriveCopyPayload & {
    copyId: string;
    /** The file's size in bytes when queued, which the copy shows while it waits. */
    size?: number;
  };
  /**
   * A copy of a Google Docs, Sheets or Slides file, or of an Office file converted into one,
   * which Drive makes under an ID of its own.
   */
  copyNative: DriveCopyPayload & {
    /** The random token the copy carries in an app property, by which a look finds it. */
    token: string;
    /** Set for a conversion: the native type the Office file becomes. */
    convertTo?: DriveNativeType;
  };
  /**
   * An Office file's copy converted into a Google Sheet. Its own definition, which no rule
   * applies: Google runs the formulas the file holds, which nothing here checks.
   */
  copyNativeSheet: DriveCopyActions["copyNative"];
  /**
   * A Google Docs, Sheets or Slides file exported into `format` and uploaded as a new file, under
   * an ID reserved when it was queued.
   */
  exportCopy: DriveCopyPayload & {
    copyId: string;
    format: DriveExportFormat;
  };
};

/** One queued Drive copy. */
export type DriveCopyAction = TaggedAction<DriveCopyActions>;

/** The kind every Drive copy made by Drive's own copy is queued as. Each is auto-approvable. */
export const DRIVE_COPIES: ActionKind = { tag: "driveCopies", label: "Drive copies" };

/**
 * The kind an exported copy is queued as. Its own kind, since an auto-approvable action joins no
 * kind that already holds one: approving `driveCopies` automatically never covered exports.
 */
export const DRIVE_EXPORT_COPIES: ActionKind = {
  tag: "driveExportCopies", label: "Drive exported copies",
};

/**
 * What the card of a conversion into a Google Sheet says of the formulas the file holds, which
 * Google runs and nothing here checks as a Sheets edit's are: why it waits for the user.
 */
export const SHEET_FORMULAS_UNCHECKED =
  "Google Sheets runs the formulas the file holds, which this gatekeeper does not check: one can " +
  "make Google fetch a web address built from the sheet's contents.";

/** What each native type is, as Drive and the Office conversion name it, and as a card says it. */
export const NATIVE_TYPES: Record<DriveNativeType, {
  mimeType: string; kind: OfficeKind; noun: string;
}> = {
  document: { mimeType: GOOGLE_DOC_MIME_TYPE, kind: "doc", noun: "Google Doc" },
  spreadsheet: { mimeType: GOOGLE_SHEET_MIME_TYPE, kind: "sheets", noun: "Google Sheet" },
  presentation: {
    mimeType: GOOGLE_SLIDES_MIME_TYPE, kind: "slides", noun: "Google Slides presentation",
  },
};

/** Whether `value` names a native type a file can be converted into. */
function isNativeType(value: string): value is DriveNativeType {
  return Object.hasOwn(NATIVE_TYPES, value);
}

/** What applying a Drive copy needs of its gatekeeper beyond what every write does. */
export type DriveCopiesHost = DriveWritesHost & {
  api: Pick<DriveApi,
    "copyFile" | "findByToken" | "getConversionSource" | "getMaxImportSize" | "openExport" | "upload">;
  /** Where the file a native copy or a converted upload made is recorded, under its action's ID. */
  madeFiles: Pick<MadeFiles, "put">;
  /** The binding's writes still to be decided, read as they stand, by ID. */
  queued(): readonly QueuedWrite[];
};

/** The files native copies and converted uploads made, by the ID of the action that made each. */
export type MadeFiles = {
  /** The file action `id` made, if it was a native copy or a converted upload that was made. */
  get(id: number): string | undefined;
  /** Records that action `id` made file `fileId`. */
  put(id: number, fileId: string): void;
};

/**
 * Where the file each native copy or converted upload made is kept, by action ID: the prefix
 * native copies were kept under before uploads existed, which their `pending:<n>` IDs still need.
 * Never swept: `pending:<n>` names that file for as long as anything holds the ID, and action IDs
 * are never reused.
 */
const MADE_FILE_PREFIX = "driveCopies:made:";

/** The made-file records of one Drive binding, kept in its Durable Object's storage. */
export function madeFiles(kv: Pick<DurableObjectStorage["kv"], "get" | "put">): MadeFiles {
  return {
    get: id => kv.get<string>(`${MADE_FILE_PREFIX}${id}`),
    put: (id, fileId) => kv.put(`${MADE_FILE_PREFIX}${id}`, fileId),
  };
}

/**
 * The refusal of a call given the ID of a copy or an upload that still waits. An auto-approval
 * rule may make the file moments later, with no one to approve it, so this asks for a look later
 * rather than for an approval.
 */
export const FILE_WAITING =
  "That file is a copy or an upload still waiting to be made, so this cannot be done with it " +
  "yet. It is made once it is approved, which an auto-approval rule may do in moments: call " +
  "getEntry() with this ID later to see whether it has been made.";

/** The refusal of a `pending:<n>` ID that names no copy or upload. */
export const NAMES_NO_FILE =
  "That pending ID names no copy or upload that was made: it was rejected or failed, or the ID " +
  "is not a copy's or an upload's.";

const NO_LONGER_IN_SCOPE = "That file is no longer in this connection's scope.";
const FILE_IN_TRASH = "That file is in the trash, so it was not copied.";
const DESTINATION_IN_TRASH = "That folder is in the trash, so nothing was copied into it.";
const CANNOT_COPY = "The connected account can no longer copy that file into that folder.";
const CANNOT_DOWNLOAD =
  "The connected account can no longer download that file, so it was not exported.";

/** Said when Drive leaves open whether a send made an ordinary or an exported copy. */
const UNCONFIRMED_COPY =
  "Google Drive did not confirm whether this copy was made, and it may have been. Approving it " +
  "again first checks for it, so it is not made twice; rejecting it leaves any copy that was made.";

/** Said when Drive leaves open whether a send made a native copy, or a look did not find one. */
const UNCONFIRMED_NATIVE_COPY =
  "Google Drive did not confirm whether this copy was made, and it may have been: Google Drive " +
  "can take a while to show a new file. It won't be sent again. Approving it again looks for the " +
  "copy once more; rejecting it leaves any copy that was made.";

/** Said when Drive does not answer an approval's read of a copy's file or folder by its deadline. */
const DRIVE_DID_NOT_ANSWER =
  "Google Drive did not answer in time, so nothing was copied. Approving it again tries once more.";

/**
 * Said at approval of a copy of a file with edits queued before the copy that still wait, which
 * a copy made first would leave out, since Drive copies the file as it is.
 */
const EDITS_FIRST =
  "That file has changes queued before this copy that are still waiting for approval, which the " +
  "copy would leave out: Google Drive copies the file as it is on Drive. Decide them, then " +
  "approve this copy again.";

/** Said of a native copy Drive made of another type than asked for, as copyAsNative() says it. */
const DIFFERENT_TYPE = "Google Drive made a copy of a different type than was asked for";

/** What Drive refuses a copy for, and what the approver is told. */
const COPY_REFUSALS: readonly RefusalRow[] = [
  {
    status: 403, reason: "cannotCopyFile",
    message: "The owner of that file has turned off copying it for the connected account.",
  },
  {
    status: 404, reason: "notFound",
    message: "Google Drive no longer shows the file or the destination folder to the connected " +
      "account.",
  },
  { status: 403, reason: "insufficientFilePermissions", message: CANNOT_COPY },
  { status: 403, reason: "parentNotAFolder", message: "The destination is not a folder." },
  {
    status: 403, reason: "teamDriveFileLimitExceeded",
    message: "That shared drive already holds as many items as Google allows.",
  },
  {
    status: 403, reason: "storageQuotaExceeded",
    message: "There is no Drive storage left for this copy.",
  },
];

/** What Drive refuses an exported copy for: its export, or the upload of it. */
const EXPORT_COPY_REFUSALS: readonly RefusalRow[] = [
  ...COPY_REFUSALS,
  {
    status: 403, reason: "exportSizeLimitExceeded",
    message: "Google Drive exports at most 10 MB, and that file is larger in that format, so " +
      "nothing was copied.",
  },
  { status: 403, reason: "cannotDownloadFile", message: CANNOT_DOWNLOAD },
];

/** Whether `entry` is a copy: one queued under a copy definition's name. */
export function isCopyEntry(entry: QueuedWrite): entry is JournalEntry<DriveCopyAction> {
  return Object.hasOwn(DRIVE_COPY_DEFINITIONS, entry.action.kind);
}

/**
 * What copy `id` shows while it waits, and what showing it reports: the file it is a copy or an
 * export of, with a folder binding's path to the folder that held it. A copy made under a reserved
 * ID goes by that ID, a native copy by `pending:<id>`. An exported copy has no size until Google
 * exports it.
 */
export function simulatedCopy({ id, action }: { id: number; action: DriveCopyAction }): SimulatedEntry {
  let { payload } = action;
  return {
    entry: {
      id: action.kind === "copyNative" || action.kind === "copyNativeSheet"
        ? pendingId(id) : action.payload.copyId,
      name: payload.name,
      mimeType: payload.mimeType,
      isFolder: false,
      modifiedTime: new Date(payload.queuedAt),
      ...(action.kind === "copyFile" && action.payload.size !== undefined
        ? { size: action.payload.size } : {}),
      parentId: payload.toFolderId,
      ...(payload.driveId ? { driveId: payload.driveId } : {}),
      pending: true,
    },
    actionId: id,
    content: action.kind === "exportCopy"
      ? {
        kind: "export", sourceId: payload.fileId, format: action.payload.format,
        ...(payload.folderIds ? { folderIds: payload.folderIds } : {}),
      }
      : {
        kind: "copy", sourceId: payload.fileId,
        ...(payload.folderIds ? { folderIds: payload.folderIds } : {}),
      },
  };
}

/** The action a `pending:<n>` ID names, or `undefined` for an ID of any other shape. */
export function pendingActionId(fileId: string): number | undefined {
  if (!isPendingId(fileId)) return undefined;
  let digits = fileId.slice(PENDING_PREFIX.length);
  return /^\d{1,15}$/.test(digits) ? Number(digits) : undefined;
}

/** A copy as `planCopy` decides it: which definition, of what type, under which name. */
type CopyPlan = { mimeType: string; name: string } & (
  | { kind: "copyFile" }
  | { kind: "copyNative"; convertTo?: DriveNativeType }
  | { kind: "exportCopy"; format: DriveExportFormat }
);

/** The refusal a copy's options meet before anything is read. */
export function requireCopyOptions(options: { name?: string }): void {
  if (options.name !== undefined && !options.name.trim()) throw new Error("name is empty.");
}

/**
 * How a file of `source` is copied with `options`: an ordinary copy, a copy of a Google Docs,
 * Sheets or Slides file, an Office file's conversion, or a native file's export. Refuses a
 * `convertTo` the file does not convert or export to, an export of a file the connected account
 * may not download, and any other Google-native file. A folder or a shortcut is the scope proof's
 * to refuse, before this.
 */
export function planCopy(
  source: { name: string; mimeType: string; canDownload?: true },
  options: { name?: string; convertTo?: DriveNativeType | DriveExportFormat },
): CopyPlan {
  let { convertTo } = options;
  if (convertTo !== undefined && !isNativeType(convertTo)) {
    let { mimeType } = exportMimeType(
      { mimeType: source.mimeType, capabilities: { canDownload: source.canDownload === true } },
      convertTo);
    return {
      kind: "exportCopy", mimeType, name: options.name ?? exportName(source.name, convertTo),
      format: convertTo,
    };
  }
  if (convertTo !== undefined) {
    let { mimeType, kind } = nativeConversion(source.mimeType, convertTo);
    return {
      kind: "copyNative", mimeType, name: options.name ?? nativeCopyName(kind, source.name),
      convertTo,
    };
  }
  let name = options.name ?? `Copy of ${source.name}`;
  if (Object.values(NATIVE_TYPES).some(type => type.mimeType === source.mimeType)) {
    return { kind: "copyNative", mimeType: source.mimeType, name };
  }
  if (source.mimeType.startsWith(GOOGLE_NATIVE_PREFIX)) {
    throw new Error(
      "Among Google's own file types, only Google Docs, Sheets and Slides files can be copied here.");
  }
  return { kind: "copyFile", mimeType: source.mimeType, name };
}

/**
 * The native type a file of `mimeType` becomes as `convertTo`, or the refusal of a conversion it
 * does not take: only the Office types {@link OFFICE_TYPES} names convert.
 */
export function nativeConversion(
  mimeType: string, convertTo: DriveNativeType,
): { mimeType: string; kind: OfficeKind; noun: string } {
  let native = NATIVE_TYPES[convertTo];
  if (mimeType === native.mimeType) {
    throw new Error(`That file is already a ${native.noun}. Leave out convertTo to copy it as it is.`);
  }
  if (officeLabel(native.kind, mimeType) === undefined) {
    throw new Error(`Only ${OFFICE_TYPES[convertTo]} converts to a ${native.noun}.`);
  }
  return native;
}

/** An exported copy's default name: the file's, ending in `format` as an extension. */
function exportName(name: string, format: DriveExportFormat): string {
  return name.toLowerCase().endsWith(`.${format}`) ? name : `${name}.${format}`;
}

/** What each native type converts from, as a refusal names it. */
const OFFICE_TYPES: Record<DriveNativeType, string> = {
  document: "a .docx, .doc, .odt or .rtf file",
  spreadsheet: "an .xlsx, .xls, .xlsm or .ods file",
  presentation: "a .pptx, .ppt or .odp file",
};

/**
 * The refusal of a conversion of `size` bytes into native `mimeType` when it is larger than Google
 * Drive converts, if it is. When Drive's limit cannot be read, or is not read before `signal`
 * aborts, nothing is refused, and Drive decides when the copy or upload is sent. `fileId` names
 * the file converted, when there is one, in logs.
 */
export async function importLimitRefusal(
  api: Pick<DriveApi, "getMaxImportSize">, size: number | undefined, mimeType: string,
  fileId?: string, signal?: AbortSignal,
): Promise<string | undefined> {
  if (size === undefined || !Number.isFinite(size)) return undefined;
  let max = await api.getMaxImportSize(mimeType, signal).catch((error: unknown) => {
    logger.warn("could not read Drive's import size limit; converting without the check", {
      event: "drive.copies.import-size.unavailable", ...(fileId === undefined ? {} : { fileId }),
      ...(error instanceof DriveApiRequestError ? {
        httpStatus: error.status, ...(error.reason ? { providerReasons: [error.reason] } : {}),
      } : { error }),
    });
    return undefined;
  });
  if (max === undefined || size <= max) return undefined;
  return `That file is ${megabytes(size)} MB, larger than the ${megabytes(max)} MB Google Drive ` +
    "converts into this format.";
}

/**
 * The folder a copy or an upload goes into, as the binding's scope reaches it now, with the nodes
 * of `ids` read in the same batch as `reads` says, or `undefined` when the folder is out of scope
 * or invisible. A folder binding re-proves its saved path in the same batch, then that the
 * destination is a folder a write may go into from there: the positioned folder itself, a live
 * listable direct child folder of it, or the folder it was opened from; `positioned` is the
 * positioned folder. Whether the folder is in the trash, and what the account may do, is the
 * caller's to require.
 */
export async function proveDestination(
  host: Pick<DriveWritesHost, "api" | "scope">,
  payload: { toFolderId: string; folderIds?: string[] }, ids: readonly string[],
  reads: ScopeNodeReads,
): Promise<{
  destination: DriveScopeNode; positioned?: DriveScopeNode; nodes: (DriveScopeNode | undefined)[];
} | undefined> {
  let { toFolderId, folderIds } = payload;
  let scope = host.scope();
  // A single-file binding holds no folder to write into.
  if (scope.kind === "file") return undefined;
  if (scope.kind === "account") {
    let read = await host.api.getScopeNodes([...ids, toFolderId], reads);
    let destination = read.pop();
    return destination && { destination, nodes: read };
  }
  let proved = await provePath(host, folderIds, [...ids, toFolderId], reads);
  if (!proved) return undefined;
  let { path, extras } = proved;
  let child = extras.pop();
  let positioned = path.at(-1);
  if (!positioned) return undefined;
  let destination = toFolderId === positioned.id ? positioned
    : folderIds?.at(-2) === toFolderId ? path.at(-2)
    : child && isListableFolderNode(child) && isDirectChild(child, positioned) ? child
    : undefined;
  return destination && { destination, positioned, nodes: extras };
}

/**
 * The file of a copy and the folder it goes into, as {@link proveDestination} reaches them, or
 * `undefined` when either is out of scope or invisible, given up on when `signal` aborts. On a
 * folder binding the file must be a live direct child of the positioned folder.
 */
async function proveCopy(
  host: Pick<DriveWritesHost, "api" | "scope">, payload: DriveCopyPayload, signal: AbortSignal,
): Promise<{ source: DriveScopeNode; destination: DriveScopeNode } | undefined> {
  let proved = await proveDestination(host, payload, [payload.fileId], { signal });
  let source = proved?.nodes[0];
  if (!proved || !source) return undefined;
  if (proved.positioned && !isDirectChild(source, proved.positioned)) return undefined;
  return { source, destination: proved.destination };
}

/** Fails an approval retryably, having sent nothing, once Drive has not answered its read in time. */
function didNotAnswer(error: unknown): never {
  throw new Error(DRIVE_DID_NOT_ANSWER, { cause: error });
}

/**
 * Why a conversion of `payload`'s file cannot be made now, if it cannot: it is larger than Drive
 * converts. Its reads share one {@link readForApproval} deadline: a file Drive does not describe by
 * then leaves the copy pending, and a limit it does not say is not checked.
 */
function conversionRefusal(
  host: DriveCopiesHost, payload: DriveCopyPayload,
): Promise<string | undefined> {
  return readForApproval(async signal => {
    let { size } = await host.api.getConversionSource(payload.fileId, signal);
    return importLimitRefusal(host.api, size === undefined ? undefined : Number(size),
      payload.mimeType, payload.fileId, signal);
  }, didNotAnswer);
}

/**
 * Refuses for good a copy that may not be made at apply, having made nothing, except for a
 * refusal a later approval can pass, which leaves it pending. A copy may cross drives, as Drive
 * allows, so no drive is compared. The scope proof is the last request before the send: Drive is
 * given the folder's ID, not the path the proof walked, so a conversion's reads go first, and what
 * they refuse is said once the proof passes. A conversion takes the file's type from the proof
 * too, since only the last read before the send sees a revision that changed it to a type that
 * does not convert (https://developers.google.com/workspace/drive/api/reference/rest/v3/files#File).
 * The proof has its own {@link readForApproval} deadline, which leaves the copy pending, as does
 * an edit of the file queued before copy `id` that still waits: one queued while the copy was
 * being queued can pass the queue's own refusal with a lower ID.
 */
async function requireStillCopyable(
  host: DriveCopiesHost, id: number,
  payload: DriveCopyPayload & { convertTo?: DriveNativeType; format?: DriveExportFormat },
): Promise<void> {
  let { convertTo } = payload;
  await requireWritable(host);
  if (host.queued().some(entry =>
    entry.id < id && editedFile(entry.action)?.target.fileId === payload.fileId)) {
    throw new Error(EDITS_FIRST);
  }
  let converting = convertTo === undefined ? undefined : conversionRefusal(host, payload);
  await converting?.catch(() => {});
  let proved = await readForApproval(signal => proveCopy(host, payload, signal), didNotAnswer);
  if (!proved) throw new ActionApplyError(NO_LONGER_IN_SCOPE);
  let { source, destination } = proved;
  if (source.trashed !== false) throw new ActionApplyError(FILE_IN_TRASH);
  // Google copies into a folder that is in the trash, and the copy would be live in a folder no
  // listing shows.
  if (destination.trashed !== false) throw new ActionApplyError(DESTINATION_IN_TRASH);
  if (destination.mimeType !== FOLDER_MIME_TYPE || source.canCopy !== true ||
      destination.canAddChildren !== true) {
    throw new ActionApplyError(CANNOT_COPY);
  }
  if (convertTo !== undefined &&
      officeLabel(NATIVE_TYPES[convertTo].kind, source.mimeType) === undefined) {
    throw new ActionApplyError(
      `That file is no longer ${OFFICE_TYPES[convertTo]}, so it was not converted.`);
  }
  if (payload.format !== undefined && source.canDownload !== true) {
    throw new ActionApplyError(CANNOT_DOWNLOAD);
  }
  let refused = await converting;
  if (refused !== undefined) throw new ActionApplyError(refused);
}

/**
 * Makes one approved copy under its reserved ID: an ordinary copy, or an exported one. A look
 * reads that ID, with the folder the copy goes into: found, the copy was made; not found while the
 * account can list that folder's contents, it was not, since a copy made there takes the folder's
 * access, and a send under the same ID could make no second one anyway. Drive answers 404 for a
 * file the account cannot read as for one that does not exist
 * (https://developers.google.com/workspace/drive/api/guides/handle-errors#notFound), and answers a
 * folder whose contents the account's access no longer reaches with `canListChildren` false
 * (https://developers.google.com/workspace/drive/api/guides/limited-expansive-access#list-children-of-a-folder-with-limited-access),
 * so while the folder is not seen, or seen without its contents, the copy may be there out of the
 * account's sight, and the look proves nothing; nor does one Drive does not answer by the
 * {@link readForApproval} deadline.
 */
function copyUnderId(
  host: DriveCopiesHost, id: number,
  payload: DriveCopyActions["copyFile"] | DriveCopyActions["exportCopy"],
  make: (commit: SendCommit) => Promise<unknown>,
): Promise<string> {
  let { fileId, copyId, toFolderId } = payload;
  let exported = "format" in payload;
  return sendOnce<string>(host, id, {
    log: logger.with({ actionId: id, actionKind: exported ? "exportCopy" : "copyFile", fileId }),
    events: "drive.copies",
    look: () => readForApproval<Looked<string>>(async signal => {
      let [made, destination] = await host.api.getScopeNodes([copyId, toFolderId], { signal });
      return made ? { found: copyId }
        : { conclusive: destination !== undefined && isListableFolderNode(destination) };
    }, () => ({ conclusive: false })),
    check: async () => {
      await requireStillCopyable(host, id, payload);
      return {};
    },
    send: async commit => {
      // An `undefined` result: Drive refused the ID as used, so an earlier send made the copy.
      await make(commit);
      return copyId;
    },
    // An exported copy is an upload, which makes nothing until its last chunk.
    markAtCommit: exported,
    repeatable: true,
    refusal: error => exported
      ? driveRefusal(error, EXPORT_COPY_REFUSALS, "Google Drive refused this exported copy.")
      : driveRefusal(error, COPY_REFUSALS, "Google Drive refused this copy."),
    unconfirmed: UNCONFIRMED_COPY,
    logFields: made => ({ copyFileId: made }),
  });
}

/**
 * Makes one approved native copy, with its token, and records the file it made. A look searches
 * for the token in the corpus of the folder the copy goes into as it was queued, then in every
 * file the account has reached (see DriveApi.findByToken), by the deadline lookForToken gives it;
 * not finding it by then leaves the copy unconfirmed and is never followed by a send. A copy
 * Drive made of another type than asked for is not the one queued, so it fails the copy rather
 * than being recorded.
 */
async function copyNative(
  host: DriveCopiesHost, id: number, payload: DriveCopyActions["copyNative"],
): Promise<void> {
  let { fileId, token, name, toFolderId, mimeType, convertTo, driveId } = payload;
  let made = await sendOnce<DriveMadeFile>(host, id, {
    log: logger.with({ actionId: id, actionKind: "copyNative", fileId }),
    events: "drive.copies",
    look: async () => {
      let found = await lookForToken(host.api, COPY_TOKEN_PROPERTY, token, corpusOf(driveId));
      return found ? { found } : { conclusive: false };
    },
    check: async () => {
      await requireStillCopyable(host, id, payload);
      return {};
    },
    send: async () => {
      let copy = await host.api.copyFile(fileId, {
        name, parents: [toFolderId], ...(convertTo === undefined ? {} : { mimeType }),
        // Drive keeps the file's own app properties unless cleared. A conversion's markers would
        // have openGoogleDoc() offer this copy for reuse as that conversion, a converted upload's
        // token would have that upload's look find the copy, and a save's marker would let a save
        // replace the copy's content.
        appProperties: {
          [COPY_TOKEN_PROPERTY]: token, [CONVERTED_FROM_PROPERTY]: null,
          [SOURCE_MODIFIED_PROPERTY]: null, [UPLOAD_TOKEN_PROPERTY]: null, [SAVED_PROPERTY]: null,
        },
      });
      // Not Drive's error class, so the outcome is read as open: the next approval looks.
      if (!copy) throw new Error("Google Drive answered a copy made without an ID as already made");
      return copy;
    },
    repeatable: false,
    refusal: error => driveRefusal(error, COPY_REFUSALS, "Google Drive refused this copy."),
    unconfirmed: UNCONFIRMED_NATIVE_COPY,
    logFields: copy => ({ copyFileId: copy.id }),
  });
  if (made.mimeType !== undefined && made.mimeType !== mimeType) {
    // The file Drive made stays, as any copy a rejection leaves does, so the outcome is recorded as
    // unknown, which nothing approves again, and its marker stays as any unknown outcome's does
    // until the user rejects it.
    logger.warn("Google Drive made a copy of another type than was asked for", {
      event: "drive.copies.type.mismatch", actionId: id, actionKind: "copyNative", fileId,
      copyFileId: made.id, outcome: "failed",
    });
    throw new ActionOutcomeUnknownError(DIFFERENT_TYPE);
  }
  // Before the action set retires the record, so that `pending:<n>` never names nothing between.
  host.madeFiles.put(id, made.id);
}

/** The approval card of any copy. */
function describeCopy(
  payload: DriveCopyPayload & { convertTo?: DriveNativeType; format?: DriveExportFormat },
) {
  let builder = buildDescription(`Copy Google Drive file ${codeSpan(payload.fileId)} into folder ${
    codeSpan(payload.toFolderId)}, as the connected account.`);
  if (payload.convertTo !== undefined) {
    builder.prose(`The copy is converted to a ${NATIVE_TYPES[payload.convertTo].noun}.`);
  }
  if (payload.convertTo === "spreadsheet") builder.prose(SHEET_FORMULAS_UNCHECKED);
  if (payload.format !== undefined) {
    builder.prose(`The copy is the file exported to ${payload.format}: Google's own conversion ` +
      "of the file as it is when this is approved. What it keeps depends on the format: a Word " +
      "export, for example, can include comments and suggested edits as tracked changes.");
  }
  // No other account can see that folder, so the card names it in words of its own.
  if (payload.toMyDrive) {
    builder.prose("The folder it goes into is the top level of the connected account's My Drive.");
  }
  builder.prose(
    "The copy takes the sharing of the folder it goes into: everyone with access to that folder " +
    "can open it.");
  builder.inline("File", payload.fileId);
  if (payload.fileName !== undefined) builder.inline("File name", payload.fileName);
  builder.inline("Copy name", payload.name);
  builder.inline("To folder", payload.toFolderId);
  if (payload.toName !== undefined) builder.inline("To folder name", payload.toName);
  if (payload.convertTo !== undefined) {
    builder.inline("Converted to", NATIVE_TYPES[payload.convertTo].noun);
  }
  if (payload.format !== undefined) builder.inline("Exported to", payload.format);
  return { title: "Copy a Google Drive file", ...builder.finish(), implementsRevert: false };
}

/** A native copy's definition, which a conversion into a Google Sheet shares but for its verdict. */
const COPY_NATIVE: ActionDefinition<DriveCopyActions["copyNative"], DriveCopiesHost> = {
  kind: DRIVE_COPIES,
  autoApprovable: true,
  // Drive gives the copy its ID only once it is made, so nothing can show it under that ID.
  delivery: "await-decision",
  claimBeforeApply: true,
  describe: describeCopy,
  apply: async (payload, host, ctx) => {
    await copyNative(host, ctx.id, payload);
  },
};

/** The declared Drive copies, which drive-actions.ts combines with the other Drive writes. */
export const DRIVE_COPY_DEFINITIONS: {
  copyFile: ActionDefinition<DriveCopyActions["copyFile"], DriveCopiesHost>;
  copyNative: ActionDefinition<DriveCopyActions["copyNative"], DriveCopiesHost>;
  copyNativeSheet: ActionDefinition<DriveCopyActions["copyNativeSheet"], DriveCopiesHost>;
  exportCopy: ActionDefinition<DriveCopyActions["exportCopy"], DriveCopiesHost>;
} = {
  copyFile: {
    kind: DRIVE_COPIES,
    // Into the bound resource, changing no existing file's sharing: neither rule 2 nor rule 7.
    autoApprovable: true,
    delivery: "continue-with-simulation",
    claimBeforeApply: true,
    describe: describeCopy,
    apply: async (payload, host, ctx) => {
      let { fileId, copyId, name, toFolderId } = payload;
      await copyUnderId(host, ctx.id, payload,
        () => host.api.copyFile(fileId, { id: copyId, name, parents: [toFolderId] }));
    },
  },
  copyNative: COPY_NATIVE,
  // Rule 4: Google runs the formulas the Office file holds, which no Sheets edit check sees.
  copyNativeSheet: { ...COPY_NATIVE, autoApprovable: false },
  exportCopy: {
    kind: DRIVE_EXPORT_COPIES,
    autoApprovable: true,
    delivery: "continue-with-simulation",
    claimBeforeApply: true,
    describe: describeCopy,
    apply: async (payload, host, ctx) => {
      let { fileId, copyId, name, toFolderId, mimeType } = payload;
      await copyUnderId(host, ctx.id, payload, async commit => {
        let exported = await host.api.openExport(fileId, mimeType);
        // The export is read only as the upload sends it, which the binding's decisions wait on,
        // so a wait for bytes Drive stops sending must end. Google exports the file as it is when
        // it answers, which may be after the file left the binding, so the copy's checks are made
        // again before the request that makes the copy, once all of the export is read.
        return host.api.upload(readTimed(exported), mimeType,
          { create: { id: copyId, name, parents: [toFolderId] } }, async () => {
            await requireStillCopyable(host, ctx.id, payload);
            commit();
          }, commit.undo);
      });
    },
  },
};
