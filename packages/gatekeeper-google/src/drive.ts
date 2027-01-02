import { DurableObject, RpcTarget, RpcStub } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import {
  GatekeeperUserVerifier, Gatekeeper, ResourceDescription, ApprovalQueue, ObservationDescription,
  Cursor, ActionKind, GitCache, type AccessDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { UiModule } from "@gadgets/workshop-shared/gadget-ui";
import { describeDriveAccess } from "./preflight";
import { ActionJournal } from "@gadgets/gatekeeper-kit/actions";
import { ActionFileStore, type ActionFileReference } from "@gadgets/gatekeeper-kit/action-files";
import { hexEncode } from "@gadgets/gatekeeper-kit/connect-nonce";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import type { GoogleDocEditSession, GoogleDocReadSession } from "./docs-types";
import { GoogleDocsApi } from "./docs-api";
import { GoogleSheetsApi } from "./sheets-api";
import { GoogleSlidesApi } from "./slides-api";
import {
  boundProps, createFileOnce, isSimulated, UNCREATED_FILE_ID, type SimulatedFileProps,
} from "./creation";
import { GooglePresentationReadSessionImpl, GooglePresentationSessionImpl } from "./slides";
import { GoogleSpreadsheetReadSessionImpl, GoogleSpreadsheetSessionImpl } from "./sheets";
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
  type DrivePermissionRecord,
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
  hasPendingMove, moveAhead, MOVE_PENDING, MOVE_WAITING,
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
  shownFileName, writeAttempts, writeRefusal, WRITES_GRANT_MISSING, type DriveActor,
  type DriveWriteTargetPayload, type QueuedWrite,
} from "./drive-writes";
import {
  CONVERSION_FAILED, pdfConverter, pdfUpload, releasedAtEnd, TranscriptionRefusal,
  type PdfConverter, type PdfRangeReader, type PdfRead,
} from "./drive-pdf";
import {
  downloadableFile, exactRange, exportMimeType, fileReadRange, FILE_CHANGED, fromByte, handOver,
  idleTimed, type OpenedFileRead,
} from "./drive-file-read";
import { requireDriveObserver, scopeRoot } from "./drive-observers";
import { requireFileSubresources } from "./file-subresources";
import { outsideScope, readFolderRoot, type FolderLocation } from "./drive-folder-scope";
import {
  COPY_SINGLE_FILE, driveModifiedTime, DriveFolderSessionCore, DriveSessionCore,
  GOOGLE_DOC_MIME_TYPE, GOOGLE_SHEET_MIME_TYPE, GOOGLE_SLIDES_MIME_TYPE, MOVE_INTO_ITSELF,
  MOVE_SINGLE_FILE, PDF_MIME_TYPE, requireDriveBindingScope, type DriveBindingScope,
  type DriveCore, type DriveFolderSessionCoreOptions, type DriveUploadDestination,
  type DriveCopyTarget, type DriveWriteTarget, type NativeRead, type NativeReadOptions,
  type SimulatedEntry, type SimulatedListing, UPLOAD_SINGLE_FILE,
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
import { verifyGoogleSubresourceAccess, type GoogleVerifierApi } from "./google-verifier-types";
import DOCS_READ_TYPES_CODE from "./docs-read-types.txt";
import DRIVE_READ_TYPES_CODE from "./drive-read-types.txt";
import DRIVE_TYPES_CODE from "./drive-types.txt";
import COMMENT_TYPES_CODE from "./comment-types.txt";
import { obsContext } from "./observability.js";
import { accountTokens, userAccount } from "./auth-retry";
import type { GoogleDocSnapshot } from "./doc-actions";
import {
  docSourceUnder, driveDocSource, GoogleDocEditSessionImpl, GoogleDocReadSessionImpl,
  type DocFreshness, type DocSource,
} from "./docs";
import { lazyDocStore, type DriveDocCopies } from "./docs-copy";
import { ReadGate } from "./read-gate";
import {
  GOOGLE_DRIVE_RESOURCE, nativeFileUrl, DRIVE_WRITES_GRANT, type DriveAccessLevel,
} from "./resources";
import { forgetObserver } from "./observers";
import type {Pager} from "./cursor";
import { RpcCursor } from "./shared-approval-queue";
import { stripTypeModulePrefix } from "./type-bundle";

const driveLogger = obsContext.createLogger({
  component: "gatekeeper.google.drive", vendorId: "google",
});

/**
 * The longest an upload's Drive reads wait, all told, between keeping its bytes and queueing it:
 * until it is queued there is no action to reject, so nothing else could free them.
 */
const HELD_UPLOAD_READ_MAX_MS = 30 * 1000;

/** The random bytes of a native copy's or a converted upload's token, by which a look finds what it made. */
const TOKEN_BYTES = 16;

/** A native copy's or a converted upload's token. */
function generateToken(): string {
  return hexEncode(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)));
}

type Env = Cloudflare.Env & {
  // `write` (the default) or `read`: the most this deployment lets a Drive connection do.
  GOOGLE_DRIVE_ACCESS?: string;
};

let driveReadAgentTypesCode: string | undefined;
let driveAgentTypesCode: string | undefined;

/** The Drive read declarations, which every Drive binding's bundle holds. */
export function getDriveReadAgentTypesCode(): string {
  return driveReadAgentTypesCode ??= stripTypeModulePrefix(DRIVE_READ_TYPES_CODE);
}

/** The Drive write declarations, which only a read and write binding's bundle adds. */
export function getDriveAgentTypesCode(): string {
  return driveAgentTypesCode ??= stripTypeModulePrefix(DRIVE_TYPES_CODE);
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
      stripTypeModulePrefix(DOCS_TYPES_CODE),
      stripTypeModulePrefix(SHEETS_TYPES_CODE),
      stripTypeModulePrefix(SLIDES_TYPES_CODE),
      getDriveAgentTypesCode(),
    ] : []),
  ].join("\n");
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
  #creating = new SerialTaskQueue();
  #getToken = accountTokens(this.ctx.exports, () => this.#bound.userObjectId);
  #api = new DriveApi(this.#getToken);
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
  #applyApi = new DriveApi(async opts => this.#approvalToken ?? this.#getToken(opts));
  #host = {
    api: this.#applyApi,
    // Comments that quote a Doc and suggested edits are sent through Docs, under the same token.
    docs: new GoogleDocsApi(async opts => this.#approvalToken ?? this.#getToken(opts)),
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
    slides: new GoogleSlidesApi(this.#getToken),
    sheets: new GoogleSheetsApi(this.#getToken),
    docs: new GoogleDocsApi(this.#getToken),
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
    let account = userAccount(this.ctx.exports, this.#bound.userObjectId);
    if ((await account.getGrantedResourceUrlPatterns()).includes(DRIVE_WRITES_GRANT)) return true;
    await this.#getToken({ reloadStored: true });
    return false;
  }

  /** Why this binding cannot make changes now, if it cannot: asked at queue and at apply. */
  #writeRefusal(): Promise<string | undefined> {
    return writeRefusal({
      deployment: driveAccessCap(this.env), access: this.#bound.access, scope: this.#scope,
      holdsGrant: () => this.#holdsWritesGrant(),
    });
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
    await this.#getToken({ reloadStored: true });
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
    let convertPdf = pdfConverter(this.env);
    let writes: DriveQueue = {
      access: this.#writes ? "write" : "read",
      writeRefusal: () => this.#writeRefusal(),
      actor: () => this.#actor(),
      useStoredToken: async () => {
        await this.#getToken({ reloadStored: true });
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
    return new GoogleDriveSessionImpl({
      driveApi: this.#api,
      docsApi: new GoogleDocsApi(this.#getToken),
      sheetsApi: new GoogleSheetsApi(this.#getToken),
      slidesApi: new GoogleSlidesApi(this.#getToken),
      convertPdf,
      scope: this.#scope,
      writes,
      // A read-only binding's native sessions have no write method at all.
      editors: this.#writes ? this.#editors : undefined,
      // They keep their Docs with the file's pending edits all the same: an edit waits in the
      // journal while the deployment's setting refuses writes, and what it made stays stored.
      docCopies: fileId => this.#editors.docCopies(fileId),
      // A refused file the connection stores a copy of loses it where the connection does not
      // reach the file, on a read-only connection as on any other.
      docRefused: (fileId, file, path) => this.#editors.docRefused(fileId, file, path),
    }, approvalQueue.dup());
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
      (verified = await this.#getToken(opts ?? { reloadStored: true })));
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
  // error without Google's per-file reason. addObserver() enforces what no read reports: a Drive
  // grant, the bound folder or file, the units reads recorded before they reported subresources,
  // and the admission fence earlier releases latched after owner-relative reads.

  get #scope(): DriveBindingScope {
    return requireDriveBindingScope(this.#bound.scope);
  }

  async addObserver(_id: string, user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    await requireDriveObserver(
      this.ctx.storage.kv, this.#scope, user as unknown as Fetcher<GoogleVerifierApi>);
  }

  async removeObserver(id: string): Promise<void> {
    forgetObserver(this.ctx.storage.kv, id);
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
    // Legacy recorded reads and the withholding fence remain checks for addObserver(), not preflight.
    return describeDriveAccess(this.#getToken, scopeRoot(this.#scope), subresources);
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

/** What a Drive session and every folder session opened from it are built with. */
type DriveSessionDeps = {
  driveApi: DriveApi;
  docsApi: GoogleDocsApi;
  sheetsApi: GoogleSheetsApi;
  slidesApi: GoogleSlidesApi;
  /** Absent when the deployment has no Workers AI binding, so PDFs cannot be read. */
  convertPdf?: PdfConverter;
  scope: DriveBindingScope;
  writes: DriveQueue;
  /** The binding's edits of native files; absent on a read-only binding. */
  editors?: DriveFileEditors;
  /**
   * What the connection's Doc store keeps of a file, with the file's pending edits
   * (`DriveFileEditors.docCopies`).
   */
  docCopies: (fileId: string) => DriveDocCopies;
  /** Told of each file a folder session is refused (`DriveFileEditors.docRefused`). */
  docRefused?: DriveFolderSessionCoreOptions["refused"];
};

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
  #deps: DriveSessionDeps;
  #driveApi: DriveApi;
  #scope: DriveBindingScope;
  /** Set exactly when the scope is a folder, so no core has to be built to learn which it is. */
  #location?: FolderLocation;
  #approvalQueue: RpcStub<ApprovalQueue>;
  #writes: DriveQueue;

  constructor(
    deps: DriveSessionDeps, approvalQueue: RpcStub<ApprovalQueue>, location?: FolderLocation,
  ) {
    super();
    this.#deps = deps;
    this.#driveApi = deps.driveApi;
    this.#scope = deps.scope;
    this.#location = deps.scope.kind === "folder"
      ? location ?? {folderIds: [deps.scope.folderId]}
      : undefined;
    this.#approvalQueue = approvalQueue;
    this.#writes = deps.writes;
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
      return new GoogleDriveSessionImpl(this.#deps, queue, location);
    });
  }

  /** The Drive folder this session stands on; none for a file binding or the whole account. */
  #folder(): string | undefined {
    return this.#location?.folderIds.at(-1);
  }

  /**
   * The source of Doc `documentId` for this session: the binding's shared one where it edits
   * files, and otherwise one over the connection's copies; under the folder the session stands
   * on. Call it only for a file the scope check let this session reach: it makes what the
   * connection keeps of the file.
   */
  #docSource(documentId: string): DocSource {
    let docs = this.#deps.docCopies(documentId);
    let open = (freshness?: DocFreshness) =>
      driveDocSource(this.#deps.docsApi, this.#driveApi, documentId, docs, freshness);
    return docSourceUnder(
      this.#deps.editors ? this.#deps.editors.docsSource(documentId, open) : open(), this.#folder());
  }

  async openGoogleDoc(fileId: string): Promise<GoogleDocReadSession | GoogleDocEditSession> {
    let editors = this.#deps.editors;
    return this.#openNative(fileId, GOOGLE_DOC_MIME_TYPE, "Google Doc",
      (documentId, queue, read, target) => editors
        // Made here, which an open the scope check refuses never reaches.
        ? new GoogleDocEditSessionImpl({
          docsApi: this.#deps.docsApi, driveApi: this.#driveApi, documentId, approvalQueue: queue, read,
          changes: editors.docs(target, queue),
          source: this.#docSource(documentId),
        })
        : new GoogleDocReadSessionImpl(
          this.#deps.docsApi, this.#driveApi, documentId, queue, read,
          this.#deps.docCopies(documentId), this.#folder()));
  }

  async openGoogleSheet(
    fileId: string,
  ): Promise<GoogleSpreadsheetReadSession | GoogleSpreadsheetSession> {
    let editors = this.#deps.editors;
    return this.#openNative(fileId, GOOGLE_SHEET_MIME_TYPE, "Google Sheet",
      (spreadsheetId, queue, read, target) => editors
        ? new GoogleSpreadsheetSessionImpl(
          this.#deps.sheetsApi, spreadsheetId, queue, read, editors.sheets(target, queue))
        : new GoogleSpreadsheetReadSessionImpl(this.#deps.sheetsApi, spreadsheetId, queue, read));
  }

  async openGoogleSlides(
    fileId: string,
  ): Promise<GooglePresentationReadSession | GooglePresentationSession> {
    let editors = this.#deps.editors;
    return this.#openNative(fileId, GOOGLE_SLIDES_MIME_TYPE, "Google Slides presentation",
      (presentationId, queue, read, target) => editors
        ? new GooglePresentationSessionImpl(
          this.#deps.slidesApi, presentationId, queue, read, editors.slides(target, queue))
        : new GooglePresentationReadSessionImpl(this.#deps.slidesApi, presentationId, queue, read));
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
    let convert = this.#deps.convertPdf;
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
      return hasPendingMove([target.fileId], pending) ? MOVE_PENDING : moveAhead(target, pending);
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
      return moveAhead(target, pending) ??
        (hasPendingRename(target.fileId, pending) ? RENAME_PENDING : undefined);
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
    await this.#refuseBehindMove(target);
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
      let refusal = (pending: readonly QueuedWrite[]) => moveAhead(target, pending) ??
        (pendingNameInto(target.toFolderId, fileName, pending) ? NAME_WAITING : undefined);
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

  /** Refuses a write a waiting move is {@link moveAhead} of; only a folder binding's queue is read. */
  async #refuseBehindMove(target: DriveWriteTarget | DriveCopyTarget): Promise<void> {
    if (target.folderIds) await this.#refuseQueued(pending => moveAhead(target, pending));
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
        refused: this.#deps.docRefused,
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
    implements GoogleDriveFolderReadSession {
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

  async listComments(_fileId: string): Promise<Cursor<DriveComment>> {
    throw new Error(UNCREATED_FOLDER);
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
  }
}
