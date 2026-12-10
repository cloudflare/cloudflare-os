// The Drive files shared with a Google Group, for a Google Group connection that includes its Drive.
//
// They are found in the connection owner's Drive with Drive's own search for files the group can
// read or edit, and a file is opened only once that same search, asked again, still finds it: a
// file the group has lost since is never read. Its content is read only where a reader in the
// group could download it too, which a file's owner can forbid readers but not editors, and a
// Docs, Sheets or Slides file is exported only where the export shows no more than the group sees:
// an export carries the comments and suggested edits the owner sees, which a viewer never does.
//
// Every read reports the group's membership (`groups/member/<id>`) and each file it returns, as
// Drive's own reads name them: `drive/file/<fileId>` for its details, and `drive/content/<fileId>`
// as well for its content. A member may see a file only when their own Drive account can (and can
// download it, for its content): the owner's search proves the file was the group's when it was
// read, not that it still is, nor that Drive lets every member open it, which an organization can
// forbid its members outside it. The action log says only how many files a read returned, not their
// names, since it outlives the connection.

import { codeSpan } from "@gadgets/gatekeeper-kit/action-description";
import { CursorPager } from "./cursor";
import { isDriveFileId, isFileInvisible, isInsufficientScope, type DriveApi, type DriveFile } from "./drive-api";
import { downloadableFile, exportMimeType, readTimed } from "./drive-file-read";
import { fileSubresourceId } from "./file-subresources";
import type {
  Cursor, GroupDriveContent, GroupDriveExportFormat, GroupDriveFile, GroupDriveListOptions,
} from "./google-group-types";
import { observe } from "./groups-directory";
import { RpcCursor, type SharedApprovalQueue } from "./shared-approval-queue";

/** The most content one read returns, which is also the most Drive exports. */
const MAX_CONTENT_BYTES = 10 * 1024 * 1024;
const PAGE_SIZE = 100;
const NOT_SHARED = "This isn't a file shared with the group.";

/** What a Google Group connection's Drive reads with. */
export type GroupDriveContext = {
  /** The owner's Drive. */
  drive: DriveApi;
  queue: SharedApprovalQueue;
  /** The group, as last resolved: its main address, lowercase, which Drive names it by. */
  group: { address: string };
  /**
   * Throws unless the group still answers at that address (see GmailGroupReadContext): files are
   * found by it, and an address the group gave up may be another group's by now.
   */
  revalidate(force?: boolean): Promise<void>;
  /** What every read reports, beside its files: the group's membership. */
  membership: string;
};

/** What a read of `fileIds`' details reports. */
const detailsOf = (ctx: GroupDriveContext, fileIds: readonly string[]) =>
  [...new Set([ctx.membership, ...fileIds.map(fileId => fileSubresourceId({ kind: "file", fileId }))])];

/** What a read of file `fileId`'s content reports: its details too, which come with it. */
const contentOf = (ctx: GroupDriveContext, fileId: string) =>
  [...detailsOf(ctx, [fileId]), fileSubresourceId({ kind: "content", fileId })];

function groupFile(file: DriveFile): GroupDriveFile {
  const modifiedTime = file.modifiedTime ? new Date(file.modifiedTime) : undefined;
  const size = file.size === undefined ? undefined : Number(file.size);
  return {
    id: file.id,
    name: file.name,
    mimeType: file.mimeType ?? "application/octet-stream",
    ...(modifiedTime && !Number.isNaN(modifiedTime.valueOf()) ? { modifiedTime } : {}),
    ...(size !== undefined && Number.isSafeInteger(size) ? { size } : {}),
    ...(file.webViewLink ? { webViewLink: file.webViewLink } : {}),
    ...(file.owners?.length ? {
      owners: file.owners.flatMap(owner => owner.emailAddress
        ? [{ email: owner.emailAddress.toLowerCase(), ...(owner.displayName ? { name: owner.displayName } : {}) }]
        : []),
    } : {}),
  };
}

/** The files shared with the group whose names start with `options.namePrefix`, most recently modified first. */
export function listGroupFiles(ctx: GroupDriveContext, options: GroupDriveListOptions = {}): Cursor<GroupDriveFile> {
  const name = options.namePrefix?.trim();
  return new RpcCursor(new CursorPager<DriveFile, GroupDriveFile>({
    provider: "Google Drive",
    fetchPage: async pageToken => {
      // A cursor outlives the read that opened it, and searches by the address it was opened with.
      await ctx.revalidate(true);
      const page = await ctx.drive.listFiles({
        ...(name ? { namePrefix: name } : {}), pageSize: PAGE_SIZE, corpus: { kind: "allDrives" },
        ...(pageToken ? { pageToken } : {}),
      }, undefined, { sharedWith: { address: ctx.group.address } });
      return { items: page.files, ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}) };
    },
    buildEntries: async files => files.map(groupFile),
    authorize: files => observe(ctx, "List a Google Group's Drive files",
      `Read the names and details of ${files.length} Drive files shared with ${codeSpan(ctx.group.address)}` +
      `${name ? ", named by a prefix" : ""}.`, detailsOf(ctx, files.map(file => file.id))),
  }), ctx.queue);
}

/** Whether Drive's search, as the owner, finds `file` shared with the group, as an editor with `writers`. */
async function sharedWithGroup(ctx: GroupDriveContext, file: DriveFile, writers = false): Promise<boolean> {
  let pageToken: string | undefined;
  do {
    const page = await ctx.drive.listFiles({
      name: file.name, pageSize: PAGE_SIZE, corpus: { kind: "allDrives" }, orderBy: null,
      ...(pageToken ? { pageToken } : {}),
    }, undefined, { sharedWith: { address: ctx.group.address, ...(writers ? { writers: true } : {}) } });
    if (page.files.some(candidate => candidate.id === file.id)) return true;
    pageToken = page.nextPageToken;
  } while (pageToken);
  return false;
}

/** File `id`, refused unless it is still shared with the group. */
async function groupFileById(ctx: GroupDriveContext, id: string): Promise<DriveFile> {
  if (!isDriveFileId(id)) throw new Error("Not a Google Drive file ID.");
  await ctx.revalidate(true);
  let file: DriveFile;
  try {
    file = await ctx.drive.getFile(id);
  } catch (error) {
    // A file the owner can't see is no more the group's than one they can: the ID alone tells
    // the caller nothing. A refusal of the whole account (a rate limit, a policy, a withdrawn
    // grant) or an outage is no answer about the file, and says so.
    if (isFileInvisible(error) && !isInsufficientScope(error)) throw new Error(NOT_SHARED, { cause: error });
    throw error;
  }
  if (file.trashed || !await sharedWithGroup(ctx, file)) throw new Error(NOT_SHARED);
  return file;
}

/**
 * Refuses `file`'s content unless a member of the group could download it: its owner can forbid
 * readers, and with a stricter setting editors too, from downloading, printing or copying it.
 * `editor` says whether the group may edit it.
 */
async function requireGroupDownload(ctx: GroupDriveContext, file: DriveFile, editor: boolean): Promise<void> {
  const restrictions = await ctx.drive.getDownloadRestrictions(file.id);
  const restricted = editor ? restrictions.forWriters : restrictions.forReaders;
  if (restricted) {
    throw new Error("The file's owner doesn't let the group's members download it, so its content isn't read.");
  }
}

/** Roles that see a file's comments and suggested edits. */
const COMMENTING_ROLES: ReadonlySet<string> = new Set(["commenter", "writer", "fileOrganizer", "organizer", "owner"]);

/** The most pages of a file's permissions read to find the group's. */
const MAX_PERMISSION_PAGES = 10;

/**
 * Whether the group's own permission on `file` lets its members comment, and so see its comments
 * and suggested edits. A permission list the owner may not read answers no.
 */
async function groupMayComment(ctx: GroupDriveContext, file: DriveFile): Promise<boolean> {
  let pageToken: string | undefined;
  try {
    for (let page = 0; page < MAX_PERMISSION_PAGES; page++) {
      const list = await ctx.drive.listPermissions(file.id, pageToken ? { pageToken } : {});
      if (list.permissions.some(permission => permission.type === "group" &&
          permission.emailAddress?.toLowerCase() === ctx.group.address && COMMENTING_ROLES.has(permission.role))) {
        return true;
      }
      pageToken = list.nextPageToken;
      if (!pageToken) break;
    }
  } catch (error) {
    if (isFileInvisible(error) && !isInsufficientScope(error)) return false;
    throw error;
  }
  return false;
}

/**
 * Refuses an export of `file` that shows more than the group's members are shown. Docs, Sheets and
 * Slides export what the account exporting sees, comments and suggested edits included, which
 * someone who may only view a file never sees. So it is exported only when the owner sees no more
 * than a viewer (they can't comment either), or the group may comment or edit.
 */
async function requireGroupSeesWhatOwnerSees(ctx: GroupDriveContext, file: DriveFile, editor: boolean): Promise<void> {
  if (editor || !await ctx.drive.canComment(file.id) || await groupMayComment(ctx, file)) return;
  throw new Error("The group may only view this file, and an export would carry the comments and suggested " +
    "edits its viewers aren't shown, so it isn't exported.");
}

/**
 * Reads `content` whole, refusing more than {@link MAX_CONTENT_BYTES}, and failing once Drive has
 * sent nothing for a while (see readTimed): a body that stalls would otherwise hold the read open.
 */
async function readWhole(content: ReadableStream<Uint8Array>): Promise<ArrayBuffer> {
  const timed = readTimed(content);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of timed) {
    length += chunk.byteLength;
    if (length > MAX_CONTENT_BYTES) {
      await timed.cancel().catch(() => {});
      throw new Error(`The file's content is larger than ${MAX_CONTENT_BYTES} bytes, the most one read returns.`);
    }
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}

/** File `id`'s details, when it is shared with the group. */
export async function getGroupFile(ctx: GroupDriveContext, id: string): Promise<GroupDriveFile> {
  const info = groupFile(await groupFileById(ctx, id));
  await observe(ctx, "Read a Google Group's Drive file",
    `Read the details of a file shared with ${codeSpan(ctx.group.address)}.`, detailsOf(ctx, [id]));
  return info;
}

/** The content of file `id`, a file with content of its own, when it is shared with the group. */
export async function readGroupFile(ctx: GroupDriveContext, id: string): Promise<GroupDriveContent> {
  const file = await groupFileById(ctx, id);
  const { mimeType, size } = downloadableFile(file);
  if (size > MAX_CONTENT_BYTES) {
    throw new Error(`The file is larger than ${MAX_CONTENT_BYTES} bytes, the most one read returns.`);
  }
  await requireGroupDownload(ctx, file, await sharedWithGroup(ctx, file, true));
  const content = size === 0 ? new ArrayBuffer(0) : await readWhole((await ctx.drive.downloadRange(id, 0, size)).content);
  await observe(ctx, "Read a Google Group's Drive file",
    `Read ${content.byteLength} bytes of a file shared with ${codeSpan(ctx.group.address)}.`, contentOf(ctx, id));
  return { mimeType, size: content.byteLength, content };
}

/** Google Docs, Sheets or Slides file `id`, exported as `format`, when it is shared with the group. */
export async function exportGroupFile(
  ctx: GroupDriveContext, id: string, format: GroupDriveExportFormat,
): Promise<GroupDriveContent> {
  const file = await groupFileById(ctx, id);
  const { mimeType } = exportMimeType(file, format);
  const editor = await sharedWithGroup(ctx, file, true);
  await requireGroupDownload(ctx, file, editor);
  await requireGroupSeesWhatOwnerSees(ctx, file, editor);
  const content = await readWhole(await ctx.drive.openExport(id, mimeType));
  await observe(ctx, "Read a Google Group's Drive file",
    `Exported a file shared with ${codeSpan(ctx.group.address)} as ${format}.`, contentOf(ctx, id));
  return { mimeType, size: content.byteLength, content };
}
